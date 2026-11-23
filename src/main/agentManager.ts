// Runs one Claude Agent SDK session per project and keeps a live, in-memory
// view of each (status, recent activity, last result) built from the messages
// the SDK already streams. Status questions read this view, so they cost no
// extra agent calls and nothing polls.
//
// It also owns the permission modes (see permissions.ts) and the approvals
// agents wait on: canUseTool parks each request until the user answers it by
// voice or click.
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import type {
  AccountInfo,
  CanUseTool,
  HookCallback,
  Options,
  PermissionMode,
  PermissionResult,
  SDKMessage,
  SDKUserMessage,
} from '@anthropic-ai/claude-agent-sdk';
import type {
  AgentView,
  ApprovalView,
  EffortLevel,
  Mode,
  ModeSource,
  ModelOption,
  Provider,
} from '../shared/types';
import type { RawModelInfo } from '../shared/models';
import {
  MODE_LABEL,
  type Rules,
  SDK_MODE,
  describeRequest,
  headAndTail,
  visible,
  isLooser,
  projectKey,
  sdkLabel,
  sdkRank,
  boundaryOptions,
  leavesDir,
  settingsRules,
  touchesDir,
} from './permissions';
import {
  MessageQueue,
  checkAccount,
  cleanEnv,
  paidSettings,
  settingsFiles,
  userMessage,
} from './sdk';

export type QuerySession = AsyncIterable<SDKMessage> & {
  close(): void;
  interrupt(): Promise<unknown>;
  setPermissionMode(mode: PermissionMode): Promise<void>;
  accountInfo(): Promise<AccountInfo>;
  setModel?(model?: string): Promise<void>;
  setEffort?(effort: EffortLevel | null): Promise<void>;
  applyFlagSettings?(settings: {
    effortLevel?: EffortLevel | null;
  }): Promise<void>;
  supportedModels?(): Promise<Array<ModelOption | RawModelInfo>>;
};

export type QueryFn = (params: {
  prompt: AsyncIterable<SDKUserMessage>;
  options: Options;
}) => QuerySession;

type Session = {
  close(): void;
  setPermissionMode(mode: PermissionMode): Promise<void>;
  setModel?(model?: string): Promise<void>;
  setEffort?(effort: EffortLevel | null): Promise<void>;
  applyFlagSettings?(settings: {
    effortLevel?: EffortLevel | null;
  }): Promise<void>;
};

type Pending = {
  view: ApprovalView;
  toolName: string;
  input: Record<string, unknown>;
  resolve: (result: PermissionResult) => void;
};

type Agent = {
  view: AgentView;
  queue: MessageQueue;
  session: Session;
  cwd: string;
  deniedTools: Set<string>;
  pending: Map<string, Pending>;
  // The loosest SDK mode the app has set for this session and not yet
  // replaced. The session may report any mode up to this one (a mode change
  // can still be in flight); anything looser was not the app's doing.
  allowedRank: number;
  // Resolves true once the session's login is confirmed as the Max plan:
  // nothing is sent to it before.
  ready: Promise<boolean>;
  // When it last finished a turn, to pick the agent idle the longest.
  idleSince: number;
  // Closed by the app to make room for another agent: its session ending is
  // not a failure.
  retired: boolean;
  // Monotonic counter to fence concurrent live model/effort switches.
  modelSwitchSeq: number;
};

export type ModeSettings = {
  // The startup global mode (never Bypass).
  globalMode: Mode;
  // Per-project modes from the config file.
  projectModes: Record<string, Mode>;
  // Agents may never touch this folder (it holds the config file).
  protectedDir?: string;
  // Isolated Claude config directory (CLAUDE_CONFIG_DIR) for standalone login.
  claudeConfigDir?: string;
  // Active provider ('claude' or 'antigravity'). When isolated or Antigravity,
  // ~/.claude is never exempted from workspace boundary checks.
  provider?: Provider;
  // The deny and ask rules from Claude's settings for an agent in `cwd`.
  rules?: (cwd: string) => Rules;
  // Why Claude's settings for an agent in `cwd` could bill something other
  // than the Max plan (undefined: they can't).
  billing?: (cwd: string) => string | undefined;
  // How many agents may run at once. Read at every start, so a change in
  // Settings applies to the next agent.
  maxAgents?: () => number;
  // Default model and effort for newly started agents. Read at every start.
  agentModel?: () => string | undefined;
  agentEffort?: () => EffortLevel | undefined;
  // Optional lookup of supported efforts for a model (undefined = unconstrained).
  supportedEfforts?: (model?: string) => EffortLevel[] | undefined;
};

export type ModeChange = 'click' | 'voice';

// How an agent's turn ended, for the spoken announcement.
export type Outcome = 'done' | 'error';

const MAX_ACTIVITY = 50;
const DEFAULT_MAX_AGENTS = 4;
const MAX_TEXT = 300;

const DENIED_MESSAGE =
  'The user said no to this. Continue without it, or explain what you need.';
const CANCELLED_MESSAGE = 'The request was cancelled.';
const NO_QUESTIONS_MESSAGE =
  "The user can't answer questions here. Make a sensible choice and continue, or say in your reply what you need from them.";
const PROTECTED_MESSAGE =
  "The voice orchestrator's own settings are off limits to agents.";
const OUTSIDE_MESSAGE =
  "That is outside this agent's folder. Agents can only read and change files in the folder they were started in.";

export class AgentManager extends EventEmitter {
  private agents = new Map<string, Agent>();
  private globalMode: Mode;
  private projectModes: Map<string, Mode>;
  // Per-agent overrides, by project. They outlast an agent's session, so a
  // restarted agent keeps the mode, model and effort its card shows.
  private overrides = new Map<string, Mode>();
  private modelOverrides = new Map<string, string>();
  private effortOverrides = new Map<string, EffortLevel>();
  private protectedDir?: string;
  private claudeConfigDir?: string;
  private provider: Provider;
  private leavesExemptDir: string | null | undefined;
  private rules: (cwd: string) => Rules;
  private billing: (cwd: string) => string | undefined;
  private maxAgents: () => number;
  private agentModel: () => string | undefined;
  private agentEffort: () => EffortLevel | undefined;
  private supportedEfforts?: (model?: string) => EffortLevel[] | undefined;
  // Set by closeAll (the app is quitting): nothing is announced after it.
  private closing = false;

  constructor(
    private queryFn: QueryFn,
    settings: ModeSettings = { globalMode: 'manual', projectModes: {} },
  ) {
    super();
    if (settings.globalMode === 'bypass')
      throw new Error('Bypass cannot be the global mode.');
    this.globalMode = settings.globalMode;
    // Config names match folders the way spoken names do ("Billing" is
    // billing), so a stricter mode is never lost to a typo in case.
    this.projectModes = new Map(
      Object.entries(settings.projectModes).map(([name, mode]) => [
        projectKey(name),
        mode,
      ]),
    );
    this.protectedDir = settings.protectedDir;
    this.claudeConfigDir = settings.claudeConfigDir;
    this.provider = settings.provider ?? 'claude';
    this.leavesExemptDir =
      settings.claudeConfigDir || settings.provider === 'antigravity'
        ? null
        : undefined;
    this.rules =
      settings.rules ??
      ((cwd) => settingsRules(cwd, undefined, this.claudeConfigDir));
    this.billing =
      settings.billing ??
      ((cwd) =>
        paidSettings(settingsFiles(cwd, undefined, this.claudeConfigDir)));
    this.maxAgents = settings.maxAgents ?? (() => DEFAULT_MAX_AGENTS);
    this.agentModel = settings.agentModel ?? (() => undefined);
    this.agentEffort = settings.agentEffort ?? (() => undefined);
    this.supportedEfforts = settings.supportedEfforts;
  }

  private compatibleEffort(
    model: string | undefined,
    effort: EffortLevel | undefined,
  ): EffortLevel | undefined {
    if (!effort) return undefined;
    const supported = this.supportedEfforts?.(model);
    if (supported && !supported.includes(effort)) return undefined;
    return effort;
  }

  getGlobalMode(): Mode {
    return this.globalMode;
  }

  // The mode an agent in this project runs in, and which layer set it.
  modeOf(project: string): { mode: Mode; source: ModeSource } {
    const override = this.overrides.get(project);
    if (override) return { mode: override, source: 'agent' };
    return this.defaultModeOf(project);
  }

  // Its mode without an override of its own.
  private defaultModeOf(project: string): { mode: Mode; source: ModeSource } {
    // A Map, so a folder named like an object key ("constructor") is just
    // a name.
    const configured = this.projectModes.get(projectKey(project));
    if (configured) return { mode: configured, source: 'project' };
    return { mode: this.globalMode, source: 'global' };
  }

  // Set (or with undefined, clear) one agent's own mode. Bypass only from a
  // confirmed click on its card.
  setAgentMode(project: string, mode: Mode | undefined, how: ModeChange): void {
    if (mode === 'bypass' && how !== 'click')
      throw new Error('Bypass can only be set by clicking the card.');
    if (!this.agents.has(project)) throw new Error(`No agent for ${project}.`);
    if (mode) this.overrides.set(project, mode);
    else this.overrides.delete(project);
    this.applyMode(project);
  }

  // Set (or clear with undefined / null) one agent's model and/or effort.
  // Passing `effort === undefined` preserves the current effort; `null` clears
  // the override back to the default agent effort (or undefined if incompatible
  // with the target model).
  setAgentModel(
    project: string,
    model: string | undefined,
    effort?: EffortLevel | null,
  ): void {
    const agent = this.agents.get(project);
    if (!agent) throw new Error(`No agent for ${project}.`);

    const seq = ++agent.modelSwitchSeq;
    const prevModel = agent.view.model;
    const prevEffort = agent.view.effort;
    const hadModelOverride = this.modelOverrides.has(project);
    const prevModelOverride = this.modelOverrides.get(project);
    const hadEffortOverride = this.effortOverrides.has(project);
    const prevEffortOverride = this.effortOverrides.get(project);

    const nextModel = model || this.agentModel();
    if (model) this.modelOverrides.set(project, model);
    else this.modelOverrides.delete(project);

    let nextEffort: EffortLevel | undefined;
    if (effort === undefined) {
      const ov = this.effortOverrides.get(project);
      nextEffort = this.compatibleEffort(
        nextModel,
        ov ?? prevEffort ?? this.agentEffort(),
      );
      if (ov && !nextEffort) this.effortOverrides.delete(project);
    } else if (effort === null) {
      this.effortOverrides.delete(project);
      nextEffort = this.compatibleEffort(nextModel, this.agentEffort());
    } else {
      this.effortOverrides.set(project, effort);
      nextEffort = effort;
    }

    agent.view.model = nextModel;
    agent.view.effort = nextEffort;

    const modelChanged = nextModel !== prevModel;
    const effortChanged = nextEffort !== prevEffort;
    if (modelChanged || effortChanged) {
      const label = nextModel ?? 'default';
      this.log(
        agent,
        nextEffort ? `Model: ${label} (${nextEffort})` : `Model: ${label}`,
      );
    } else {
      this.changed();
    }

    if (!this.isRunning(project)) return;
    if (!modelChanged && !effortChanged) return;

    const applyModel = modelChanged && agent.session.setModel;
    const applyEffort =
      (effortChanged || (modelChanged && nextEffort !== undefined)) &&
      (agent.session.setEffort || agent.session.applyFlagSettings);
    if (!applyModel && !applyEffort) return;

    const sendEffort = async (targetEffort: EffortLevel | undefined) => {
      if (agent.session.setEffort) {
        await agent.session.setEffort(targetEffort ?? null);
      } else if (agent.session.applyFlagSettings) {
        await agent.session.applyFlagSettings({
          effortLevel: targetEffort ?? null,
        });
      }
    };

    void (async () => {
      try {
        if (applyModel) {
          await agent.session.setModel!(nextModel);
          if (
            seq !== agent.modelSwitchSeq ||
            this.agents.get(project) !== agent
          ) {
            const syncSeq = agent.modelSwitchSeq;
            if (this.agents.get(project) === agent && agent.session.setModel) {
              await agent.session.setModel(agent.view.model);
            }
            if (
              syncSeq === agent.modelSwitchSeq &&
              this.agents.get(project) === agent
            ) {
              await sendEffort(agent.view.effort);
            }
            return;
          }
        }
        if (applyEffort) {
          await sendEffort(nextEffort);
          if (
            seq !== agent.modelSwitchSeq ||
            this.agents.get(project) !== agent
          ) {
            if (this.agents.get(project) === agent) {
              await sendEffort(agent.view.effort);
            }
          }
        }
      } catch (err) {
        if (
          seq !== agent.modelSwitchSeq ||
          this.agents.get(project) !== agent
        ) {
          return;
        }
        if (hadModelOverride)
          this.modelOverrides.set(project, prevModelOverride!);
        else this.modelOverrides.delete(project);
        if (hadEffortOverride)
          this.effortOverrides.set(project, prevEffortOverride!);
        else this.effortOverrides.delete(project);
        agent.view.model = prevModel;
        agent.view.effort = prevEffort;
        this.log(
          agent,
          `Could not switch model (${err instanceof Error ? err.message : String(err)}).`,
        );
      }
    })();
  }

  // Switch the global mode. Agents that follow it change with it. Unless it
  // gets looser, an agent in a looser mode (its own or its project's) is
  // brought down to it too, so "everything to Manual" really stops every
  // running agent from acting unasked.
  setGlobalMode(mode: Mode): void {
    if (mode === 'bypass')
      throw new Error('Bypass can never be the global mode.');
    // Saying the same mode again counts too ("everything to Manual").
    const loosening = isLooser(mode, this.globalMode);
    this.globalMode = mode;
    for (const project of this.agents.keys()) {
      if (!loosening && isLooser(this.modeOf(project).mode, mode))
        this.overrides.set(project, mode);
      this.applyMode(project);
    }
    // So the app can save it as the mode for the next start.
    this.emit('global-mode', mode);
  }

  get(project: string): AgentView | undefined {
    return this.agents.get(project)?.view;
  }

  list(): AgentView[] {
    return [...this.agents.values()].map((agent) => agent.view);
  }

  // Start an agent in `cwd` with a first task. If one is already running for
  // this project, the task becomes a follow-up message instead. At the limit
  // of running agents, the one idle the longest is closed to make room; if
  // none is idle, it throws and nothing starts.
  start(project: string, cwd: string, task: string): 'started' | 'sent' {
    if (this.isRunning(project)) {
      this.send(project, task);
      return 'sent';
    }
    this.makeRoom();
    this.agents.get(project)?.session.close();
    this.denyAll(this.agents.get(project));
    // A click on Bypass was for that agent: a new one in the project starts
    // without it (the config file can still give the project Bypass).
    if (this.overrides.get(project) === 'bypass')
      this.overrides.delete(project);

    const { mode, source } = this.modeOf(project);
    const model = this.modelOverrides.get(project) ?? this.agentModel();
    const effort = this.compatibleEffort(
      model,
      this.effortOverrides.get(project) ?? this.agentEffort(),
    );
    const queue = new MessageQueue();
    const agent: Agent = {
      view: {
        project,
        status: 'starting',
        startedAt: Date.now(),
        activity: [],
        mode,
        modeSource: source,
        defaultMode: this.defaultModeOf(project).mode,
        ...(model ? { model } : {}),
        ...(effort ? { effort } : {}),
        approvals: [],
      },
      queue,
      session: { close: () => {}, setPermissionMode: async () => {} },
      cwd,
      deniedTools: new Set(),
      pending: new Map(),
      allowedRank: sdkRank(SDK_MODE[mode]),
      ready: Promise.resolve(false),
      idleSince: 0,
      retired: false,
      modelSwitchSeq: 0,
    };
    this.agents.set(project, agent);
    this.log(agent, `Task: ${task}`);

    const canUseTool: CanUseTool = (toolName, input, options) =>
      this.ask(agent, toolName, input, options.signal, options.blockedPath);

    // No `model` or `settingSources`: agents behave like a normal Claude Code
    // session in that folder (the user's model, settings and CLAUDE.md),
    // except that they can't reach anything outside it (boundaryOptions).
    let session: ReturnType<QueryFn>;
    try {
      // Never start a session whose settings could bill a paid backend.
      const risk = this.billing(cwd);
      if (risk) throw new Error(risk);
      const { deny, ask } = this.rules(cwd);
      session = this.queryFn({
        prompt: queue,
        options: {
          cwd,
          ...(model ? { model } : {}),
          ...(effort ? { effort } : {}),
          env: cleanEnv(
            process.env,
            this.claudeConfigDir
              ? { claudeConfigDir: this.claudeConfigDir }
              : undefined,
          ),
          canUseTool,
          // An explicit mode: a project's own settings may not pick one for
          // an agent started by voice.
          permissionMode: SDK_MODE[mode],
          // Only so a confirmed click can switch a running agent to Bypass
          // (the SDK refuses otherwise). The app alone sets modes, and stops
          // an agent that reports a looser mode than it set.
          allowDangerouslySkipPermissions: true,
          // Allow rules in the user's or the project's Claude settings must
          // not answer for the user: in Manual every risky call comes here.
          // That also drops those files' deny and ask rules, so they are
          // handed back here (this tier keeps deny and ask rules).
          managedSettings: {
            allowManagedPermissionRulesOnly: true,
            ...(deny.length || ask.length
              ? { permissions: { deny, ask } }
              : {}),
          },
          // Locked inside `cwd`: file tools and shell commands alike.
          ...boundaryOptions(cwd, this.protectedDir),
          // A guard that fails blocks the call instead of letting it through.
          hooks: {
            PreToolUse: [{ hooks: [this.guard(agent)], onFailure: 'block' }],
          },
        },
      });
    } catch (err) {
      this.fail(agent, err);
      throw err;
    }
    agent.session = session;
    // Confirm the login before the task goes out: nothing is billed before.
    agent.ready = checkAccount(session, undefined, this.provider).then(
      (reason) => {
        if (!reason) return true;
        this.stop(agent, reason);
        return false;
      },
    );
    this.push(agent, userMessage(task, false));
    void this.consume(agent, session);
    return 'started';
  }

  // Keep the number of running agents under the limit: close the agents idle
  // the longest (a finished agent keeps its process until closed), or throw
  // if too few are idle. Closes nothing unless that makes enough room.
  private makeRoom(): void {
    const max = this.maxAgents();
    const running = [...this.agents.values()].filter((agent) =>
      this.isRunning(agent.view.project),
    );
    const excess = running.length - max + 1;
    if (excess <= 0) return;
    const idle = running
      .filter((agent) => agent.view.status === 'idle')
      .sort((a, b) => a.idleSince - b.idleSince);
    if (idle.length < excess) {
      const names = running.map((agent) => agent.view.project).join(', ');
      throw new Error(
        `Already running ${running.length} agents (${names}), and the limit is ${max}. Wait for one to finish, or raise the limit in Settings.`,
      );
    }
    for (const agent of idle.slice(0, excess))
      this.retire(agent, 'Closed to make room for a new agent.');
  }

  // Close an agent the app no longer wants running (not a failure). Its card
  // keeps the last result.
  private retire(agent: Agent, reason: string): void {
    agent.retired = true;
    agent.view.status = 'stopped';
    agent.queue.close();
    agent.session.close();
    this.denyAll(agent);
    this.log(agent, reason);
  }

  // Close every running agent, for example because the workspace changed and
  // their folders may be outside the new one.
  stopAll(reason: string): void {
    for (const agent of this.agents.values())
      if (this.isRunning(agent.view.project)) this.retire(agent, reason);
  }

  // True while the agent's session is alive and can take messages.
  isRunning(project: string): boolean {
    const status = this.agents.get(project)?.view.status;
    return status !== undefined && status !== 'error' && status !== 'stopped';
  }

  // Send a follow-up message to a running agent. fromHuman: the user's own
  // words (they targeted this agent); otherwise the orchestrator wrote it.
  send(project: string, text: string, fromHuman = false): void {
    const agent = this.agents.get(project);
    if (!agent || !this.isRunning(project)) {
      throw new Error(`No agent is running for ${project}.`);
    }
    this.push(agent, userMessage(text, fromHuman));
    agent.view.status = 'working';
    this.log(agent, `Follow-up: ${text}`);
  }

  // Messages wait until the session's login is confirmed, in order.
  private push(agent: Agent, message: SDKUserMessage): void {
    void agent.ready.then((ok) => {
      if (ok) agent.queue.push(message);
    });
  }

  closeAll(): void {
    this.closing = true;
    for (const agent of this.agents.values()) {
      agent.queue.close();
      agent.session.close();
      this.denyAll(agent);
    }
  }

  // Answer one waiting approval. Only the user's own click or words lead
  // here. Returns false if it is no longer waiting.
  answer(project: string, id: string, allow: boolean): boolean {
    const agent = this.agents.get(project);
    const pending = agent?.pending.get(id);
    if (!agent || !pending) return false;
    if (allow) {
      this.settle(agent, id, {
        behavior: 'allow',
        updatedInput: pending.input,
      });
      this.log(agent, `Allowed: ${pending.view.detail}`);
    } else {
      agent.deniedTools.add(pending.toolName);
      this.settle(agent, id, { behavior: 'deny', message: DENIED_MESSAGE });
      this.log(agent, `Denied: ${pending.view.detail}`);
    }
    return true;
  }

  // Projects with an approval waiting, oldest request first.
  waiting(project: string): ApprovalView[] {
    return this.agents.get(project)?.view.approvals ?? [];
  }

  // A tool call that needs the user's yes or no. It waits on the card (and
  // is announced) until answered, cancelled, or the session ends.
  // blockedPath: the path outside the agent's folder that made the SDK ask
  // (a shell command naming it). That is refused without asking: no answer
  // may take an agent outside its folder.
  private ask(
    agent: Agent,
    toolName: string,
    input: Record<string, unknown>,
    signal: AbortSignal,
    blockedPath?: string,
  ): Promise<PermissionResult> {
    if (this.touchesProtected(input, agent.cwd)) {
      agent.deniedTools.add(toolName);
      this.log(
        agent,
        `Refused (app settings): ${describeTool(toolName, input)}`,
      );
      return Promise.resolve({ behavior: 'deny', message: PROTECTED_MESSAGE });
    }
    if (
      blockedPath &&
      leavesDir(
        { path: blockedPath },
        agent.cwd,
        agent.cwd,
        undefined,
        this.leavesExemptDir,
      )
    ) {
      agent.deniedTools.add(toolName);
      this.log(
        agent,
        `Refused (outside its folder): ${describeTool(toolName, input)}`,
      );
      return Promise.resolve({ behavior: 'deny', message: OUTSIDE_MESSAGE });
    }
    if (
      signal.aborted ||
      agent.view.status === 'error' ||
      agent.view.status === 'stopped'
    )
      return Promise.resolve({ behavior: 'deny', message: CANCELLED_MESSAGE });
    // The app has no way to answer an agent's question.
    if (toolName === 'AskUserQuestion')
      return Promise.resolve({
        behavior: 'deny',
        message: NO_QUESTIONS_MESSAGE,
      });
    return new Promise((resolve) => {
      const view: ApprovalView = {
        id: randomUUID(),
        action: describeRequest(toolName, input, agent.cwd),
        detail: visible(describeTool(toolName, input)),
        full: fullInput(input, toolName),
        extras: inputExtras(input, toolName),
        time: Date.now(),
      };
      agent.pending.set(view.id, { view, toolName, input, resolve });
      agent.view.approvals.push(view);
      signal.addEventListener(
        'abort',
        () =>
          this.settle(agent, view.id, {
            behavior: 'deny',
            message: CANCELLED_MESSAGE,
          }),
        { once: true },
      );
      this.log(agent, `Waiting for approval: ${view.detail}`);
      this.emit('approval', agent.view.project, view);
    });
  }

  private settle(agent: Agent, id: string, result: PermissionResult): void {
    const pending = agent.pending.get(id);
    if (!pending) return;
    agent.pending.delete(id);
    agent.view.approvals = agent.view.approvals.filter((a) => a.id !== id);
    pending.resolve(result);
    this.changed();
  }

  private denyAll(agent: Agent | undefined): void {
    if (!agent) return;
    for (const id of agent.pending.keys())
      this.settle(agent, id, { behavior: 'deny', message: CANCELLED_MESSAGE });
  }

  // File or shell access to the app's own folder (the config file) is
  // refused in every mode, Bypass included.
  private touchesProtected(
    input: Record<string, unknown>,
    cwd: string,
  ): boolean {
    return (
      Boolean(this.protectedDir) && touchesDir(input, this.protectedDir!, cwd)
    );
  }

  // Runs before every tool call, in every mode. It refuses a call made in a
  // looser mode than the app set (and stops the agent), any call into the
  // app's own folder, and a file tool's path outside the agent's folder (the
  // SDK refuses those too; this is the app's own check).
  private guard(agent: Agent): HookCallback {
    const deny = (reason: string) => ({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse' as const,
        permissionDecision: 'deny' as const,
        permissionDecisionReason: reason,
      },
    });
    return async (input) => {
      if (input.hook_event_name !== 'PreToolUse') return {};
      const mode = input.permission_mode as PermissionMode | undefined;
      if (mode && this.tooLoose(agent, mode))
        return deny('The agent is in a mode the app did not set.');
      const toolInput = (input.tool_input ?? {}) as Record<string, unknown>;
      if (this.touchesProtected(toolInput, input.cwd || agent.cwd))
        return deny(PROTECTED_MESSAGE);
      if (
        leavesDir(
          toolInput,
          agent.cwd,
          input.cwd || agent.cwd,
          undefined,
          this.leavesExemptDir,
        )
      )
        return deny(OUTSIDE_MESSAGE);
      return {};
    };
  }

  // Bring a running session in line with the mode the layers give it now.
  private applyMode(project: string): void {
    const agent = this.agents.get(project);
    if (!agent) return;
    const { mode, source } = this.modeOf(project);
    const before = agent.view.mode;
    agent.view.mode = mode;
    agent.view.modeSource = source;
    agent.view.defaultMode = this.defaultModeOf(project).mode;
    this.changed();
    if (!this.isRunning(project)) {
      agent.allowedRank = sdkRank(SDK_MODE[mode]);
      return;
    }
    // Nothing to switch (and a switch still in flight keeps its allowance).
    if (mode === before) return;
    const target = SDK_MODE[mode];
    // While the switch is in flight the session may still report the old
    // mode, so allow the looser of the two until it is done.
    agent.allowedRank = Math.max(agent.allowedRank, sdkRank(target));
    this.log(agent, `Mode: ${MODE_LABEL[mode]}`);
    agent.session.setPermissionMode(target).then(
      () => {
        if (agent.view.mode === mode) agent.allowedRank = sdkRank(target);
      },
      (err: unknown) => {
        // Never leave an agent looser than the user asked: if it could not
        // be tightened, stop it.
        if (isLooser(before, mode)) {
          this.stop(
            agent,
            `Stopped: could not switch to ${MODE_LABEL[mode]} (${err instanceof Error ? err.message : String(err)}).`,
          );
        } else if (agent.view.mode === mode) {
          // It stayed in the stricter mode: show that, and keep it there.
          this.overrides.set(agent.view.project, before);
          agent.view.mode = before;
          agent.view.modeSource = 'agent';
          agent.allowedRank = sdkRank(SDK_MODE[before]);
          this.log(agent, `Could not switch to ${MODE_LABEL[mode]}.`);
        }
      },
    );
  }

  private stop(agent: Agent, reason: string): void {
    agent.queue.close();
    agent.session.close();
    this.denyAll(agent);
    this.fail(agent, new Error(reason));
    this.finished(agent, 'error');
  }

  // Tell listeners an agent's turn ended (for the spoken announcement):
  // only for the project's current agent, and not while quitting.
  private finished(agent: Agent, outcome: Outcome): void {
    if (this.closing || this.agents.get(agent.view.project) !== agent) return;
    this.emit('finished', agent.view.project, outcome);
  }

  private async consume(
    agent: Agent,
    session: AsyncIterable<SDKMessage>,
  ): Promise<void> {
    try {
      for await (const message of session) this.handle(agent, message);
      if (agent.view.status !== 'error') agent.view.status = 'stopped';
    } catch (err) {
      // The SDK reports some failures (for example an expired login) by
      // throwing from the iterator rather than with a result message.
      // Keep an earlier, more specific error if there is one. An agent the
      // app closed to make room did not fail.
      if (agent.view.status !== 'error' && !agent.retired) {
        this.fail(agent, err);
        this.finished(agent, 'error');
      }
    }
    this.denyAll(agent);
    this.changed();
  }

  // Only the app sets modes. If the session reports a looser one than the
  // app set (a project's settings or hooks at work), stop it.
  private tooLoose(agent: Agent, reported: PermissionMode): boolean {
    if (sdkRank(reported) <= agent.allowedRank) return false;
    this.stop(
      agent,
      `Stopped: the agent is in ${sdkLabel(reported)} mode, which the app did not set (it set ${MODE_LABEL[agent.view.mode]}).`,
    );
    return true;
  }

  private fail(agent: Agent, err: unknown): void {
    agent.view.status = 'error';
    agent.view.error = truncate(
      err instanceof Error ? err.message : String(err),
    );
    this.log(agent, `Error: ${agent.view.error}`);
  }

  private handle(agent: Agent, message: SDKMessage): void {
    const view = agent.view;
    if (message.type === 'system' && message.subtype === 'init') {
      // A project's own Claude settings can supply an API key; that would bill
      // the paid API instead of the Max plan. Stop on the first turn, as soon
      // as the session reports it (its first request may already be in flight).
      if (message.apiKeySource !== 'none') {
        agent.queue.close();
        agent.session.close();
        this.fail(
          agent,
          new Error(
            `Stopped: this project's settings make Claude use an API key (${message.apiKeySource}), which would bill the paid API.`,
          ),
        );
        this.finished(agent, 'error');
        return;
      }
      if (
        message.permissionMode &&
        this.tooLoose(agent, message.permissionMode)
      )
        return;
      view.status = 'working';
      this.changed();
    } else if (
      message.type === 'system' &&
      message.subtype === 'status' &&
      message.permissionMode
    ) {
      this.tooLoose(agent, message.permissionMode);
    } else if (
      message.type === 'assistant' &&
      message.parent_tool_use_id === null
    ) {
      view.status = 'working';
      for (const block of message.message.content) {
        if (block.type === 'text' && block.text.trim())
          this.log(agent, block.text.trim());
        if (block.type === 'tool_use')
          this.log(agent, describeTool(block.name, block.input));
      }
    } else if (
      message.type === 'system' &&
      message.subtype === 'permission_denied'
    ) {
      // Denials we made ourselves are already logged by canUseTool.
      if (!agent.deniedTools.delete(message.tool_name)) {
        this.log(agent, `Blocked: ${message.tool_name}`);
      }
    } else if (message.type === 'result') {
      agent.deniedTools.clear();
      if (message.subtype === 'success' && !message.is_error) {
        view.status = 'idle';
        agent.idleSince = Date.now();
        view.lastResult = truncate(message.result);
        // The result usually repeats the agent's last message; show it once.
        const last = view.activity.at(-1);
        if (last && last.text === view.lastResult) view.activity.pop();
        this.log(agent, `Finished: ${view.lastResult}`);
        this.finished(agent, 'done');
      } else {
        view.status = 'error';
        view.error = truncate(
          message.subtype === 'success'
            ? message.result
            : `Stopped early (${message.subtype})`,
        );
        this.log(agent, `Error: ${view.error}`);
        this.finished(agent, 'error');
      }
    }
  }

  private log(agent: Agent, text: string): void {
    agent.view.activity.push({
      time: Date.now(),
      text: visible(truncate(text)),
    });
    if (agent.view.activity.length > MAX_ACTIVITY) agent.view.activity.shift();
    this.changed();
  }

  private changed(): void {
    this.emit('change');
  }
}

// One-line summary of a tool call, e.g. "Read src/main.ts" or "Bash: ls -la".
export function describeTool(name: string, input: unknown): string {
  const args = (input ?? {}) as Record<string, unknown>;
  for (const key of [
    'file_path',
    'path',
    'command',
    'pattern',
    'url',
    'description',
  ]) {
    if (typeof args[key] === 'string')
      return `${name}: ${truncate(args[key] as string, 120)}`;
  }
  return name;
}

// The whole call, for the card: the user must see exactly what they allow.
// A shell command is shown as typed, its other fields (such as
// run_in_background) apart (inputExtras). The agent's own description of it
// is left out: it is the agent's words, and could make a command look
// harmless. Long text keeps its end; hidden characters are made visible.
export function fullInput(
  input: Record<string, unknown>,
  toolName = 'Bash',
): string {
  const text =
    toolName === 'Bash' && typeof input.command === 'string'
      ? input.command
      : JSON.stringify(input, null, 2);
  // Blank lines can't push the end of a command out of the box.
  const squeezed = text.replace(
    /\n(\s*\n){2,}/g,
    (gap) => `\n⟨${gap.split('\n').length - 2} blank lines⟩\n`,
  );
  return headAndTail(visible(squeezed));
}

export function inputExtras(
  input: Record<string, unknown>,
  toolName = 'Bash',
): string | undefined {
  if (toolName !== 'Bash' || typeof input.command !== 'string')
    return undefined;
  const { command: _command, description: _description, ...rest } = input;
  if (!Object.keys(rest).length) return undefined;
  // Flags (true/false) first, so a long field can't push one out of sight.
  const entries = Object.entries(rest).sort(
    ([, a], [, b]) =>
      Number(typeof b === 'boolean') - Number(typeof a === 'boolean'),
  );
  return headAndTail(
    visible(
      entries
        .map(([key, value]) => `${key}: ${JSON.stringify(value)}`)
        .join(', '),
    ),
    500,
  );
}

function truncate(text: string, max = MAX_TEXT): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}
