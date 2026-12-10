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
  HookJSONOutput,
  Options,
  PermissionMode,
  PermissionResult,
  SDKMessage,
  SDKResultMessage,
  SDKUserMessage,
  SlashCommand,
} from '@anthropic-ai/claude-agent-sdk';
import type {
  ActivityEntry,
  ActivityKind,
  AgentView,
  ApprovalView,
  EffortLevel,
  Mode,
  ModeSource,
  ModelOption,
  SlashCommandView,
} from '../shared/types';
import { DEFAULT_LOCAL_EXTRAS, type LocalExtras } from '../shared/localExtras';
import { MODES } from '../shared/types';
import { NAMES } from '../shared/agentLook';
import type { RawModelInfo } from '../shared/models';
import {
  MODE_LABEL,
  type Rules,
  SDK_MODE,
  approvalEffects,
  approvalKind,
  approvalPurpose,
  describeRequest,
  headAndTail,
  oneLine,
  visible,
  isLooser,
  projectKey,
  sdkLabel,
  sdkRank,
  boundaryOptions,
  editsInside,
  isInside,
  isOwnToolOutput,
  osRealPath,
  realPath,
  leavesDir,
  readAllowRules,
  readsInside,
  settingsRules,
  touchesDir,
  withoutReadDirs,
} from './permissions';
import { type KeptThread, isSessionId } from './chatHistory';
import {
  BROWSER_FREE_TOOLS,
  BROWSER_SERVER,
  type ApprovalLabel,
  type BrowserTools,
  browserToolId,
} from './browserTools';
import { NO_PLUGINS, type PluginRun } from './pluginAccess';
import {
  type LocalModel,
  MessageQueue,
  checkAccount,
  cleanEnv,
  commandLine,
  commandMessage,
  localModelEnv,
  paidSettings,
  settingsFiles,
  userMessage,
} from './sdk';
import { resolveCommand, skillRefused, usableCommands } from './slashCommands';
import { type PlanLimits, type UsageSession, contextPercent } from './usage';

export type QuerySession = AsyncIterable<SDKMessage> &
  UsageSession & {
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
    supportedCommands?(): Promise<SlashCommand[]>;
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

// Where a chat's lead keeps its thread and its Claude conversation
// (chatHistory.ts), so they outlast its session and the app.
export type ThreadStore = {
  // Which chat it is (its folder's name). A chat's shown name can change
  // (a project with the same name is added, then removed), its key never.
  key: string;
  load(): KeptThread | undefined;
  save(thread: KeptThread): void;
  // The chat's folder, checked again like at any start (for a new session
  // after a resume that failed).
  folder(): string;
};
// What canUseTool says about a request besides the call itself: which
// helper made it (none: the lead), and why it is asked.
type AskDetails = Pick<
  Parameters<CanUseTool>[2],
  'agentID' | 'decisionReason' | 'matchedAskRule'
>;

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
  // The first task in full (the card shows a short title), for Start again.
  task: string;
  // Claude Code's session id (from its init message): the agent may read
  // its own saved tool outputs, which are stored under it.
  sessionId?: string;
  deniedTools: Set<string>;
  pending: Map<string, Pending>;
  // The loosest SDK mode the app has set for this session and not yet
  // replaced. The session may report any mode up to this one (a mode change
  // can still be in flight); anything looser was not the app's doing.
  allowedRank: number;
  // The strictest mode the session started in or confirmed switching to
  // since its waiting requests were last checked against its mode (a
  // request may have been asked in any of them), and a count of mode
  // switches, so only the latest one's answer acts.
  strictestSince: Mode;
  modeSeq: number;
  // The mode the session last reached: its start mode, then each switch
  // once it is done. The card's mode changes at the click, before that.
  confirmedMode: Mode;
  // A stricter mode Claude Code put the session in by itself (Auto turns
  // off on a model that can't run it), once noted in its activity.
  droppedTo?: PermissionMode;
  // The mode Claude Code last reported for the session (init, status).
  reportedMode?: PermissionMode;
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
  // Folders outside its own it may read, never write: its allowed
  // plugins' folders and data folders.
  readDirs: string[];
  // Its plugins' tool servers' readable names by key, for approvals.
  serverLabels: Record<string, string>;
  // What its click or type is about, for the card (the Browser extra).
  toolLabel?: BrowserTools['label'];
  // A chat's lead: where its thread is kept, and the Claude session its
  // conversation is in (picked up again at its next start).
  history?: ThreadStore;
  conversation?: string;
  // The session this one was asked to resume, whether it has begun (sent
  // its init), and what was sent to it before, to send again to a new
  // session if the resume fails.
  resuming?: string;
  begun: boolean;
  early: SDKUserMessage[];
  // Its slash commands as its session lists them (supportedCommands, then
  // each commands_changed), unfiltered: which one /name runs is worked out
  // from the whole list (slashCommands.ts).
  commands?: SlashCommand[];
  // The turn that runs a slash command the user typed, until its result.
  // followed: a message went after it, so its result isn't the last.
  commandTurn?: { local: boolean; followed?: boolean };
  // Its background tasks still running (shell commands, helpers), as the
  // session last listed them: one may start a turn of its own when it ends.
  backgroundTasks: number;
  // Its helpers that set their own looser mode (see LEAD_DECIDES), each
  // noted once in its activity.
  looseHelpers: Set<string>;
  // The local model server and model its session runs on, fixed when it
  // started (none: the Max plan).
  local?: LocalModel;
};

export type ModeSettings = {
  // The startup global mode (never Bypass).
  globalMode: Mode;
  // Per-project modes from the config file.
  projectModes: Record<string, Mode>;
  // Agents may never touch this folder (it holds the config file), or these
  // folders (also the app's folder from before its rename).
  protectedDir?: string | string[];
  // Isolated Claude config directory (CLAUDE_CONFIG_DIR) for standalone login.
  claudeConfigDir?: string;
  // The deny and ask rules from Claude's settings for an agent in `cwd`.
  rules?: (cwd: string) => Rules;
  // Why Claude's settings for an agent in `cwd` could bill something other
  // than the Max plan (undefined: they can't).
  // `local`: the agent runs on a local model (see paidSettings).
  billing?: (cwd: string, local: boolean) => string | undefined;
  // How many agents may run at once. Read at every start, so a change in
  // Settings applies to the next agent.
  maxAgents?: () => number;
  // Where in the name pool this run starts (tests fix it; else random).
  nameStart?: number;
  // The plan's limits, asked of an agent's session after its turns.
  limits?: PlanLimits;
  // Default model and effort for newly started agents. Read at every start.
  agentModel?: () => string | undefined;
  agentEffort?: () => EffortLevel | undefined;
  // Optional lookup of supported efforts for a model (undefined = unconstrained).
  supportedEfforts?: (model?: string) => EffortLevel[] | undefined;
  // Whether a model can run Auto, as Claude Code lists it; undefined when
  // it doesn't say (the default model, the fallback list).
  runsAuto?: (model?: string) => boolean | undefined;
  // The plugins the user allowed, as an agent loads them. Read at every
  // start, so a new grant (or a plugin update) applies to the next agent.
  plugins?: () => PluginRun;
  // Where a project's lead keeps its thread: chats only (undefined for
  // anything else).
  history?: (project: string) => ThreadStore | undefined;
  // The local model agents run on instead of the Max plan, in Local mode
  // (undefined: the Max plan). Read at every start.
  localModel?: (project: string) => LocalModel | undefined;
  // What a local agent gets on top of its lean start (Settings). Read at
  // every start. Missing: none of it.
  localExtras?: () => LocalExtras;
  // The browser tools of one local agent's session (a new set each time,
  // so each agent numbers the page's elements on its own). Used only with
  // the Browser extra.
  browser?: () => BrowserTools;
};

export type ModeChange = 'click' | 'voice';

export type StartOptions = {
  newAgent?: boolean;
  // The task is the user's own words (they picked the project and typed or
  // said it), not the orchestrator's.
  fromHuman?: boolean;
  // Start again under this exact id (a stopped agent's), never another.
  reuseId?: string;
  title?: string;
  model?: string;
  effort?: EffortLevel;
};

// How an agent's turn ended, for the spoken announcement.
export type Outcome = 'done' | 'error';

// The chat pane shows this as the agent's conversation, so keep a fair amount.
const MAX_ACTIVITY = 200;
// Helpers kept per agent: all that work, and the latest that ended.
const MAX_HELPERS = 12;
const DEFAULT_MAX_AGENTS = 4;
const MAX_TEXT = 300;
// The agent's own words (its messages and its answer) are its conversation
// in the chat pane: kept with their line breaks, and much longer.
const MAX_ANSWER = 8000;
const MAX_TASK_TITLE = 80;

// A lead's helpers follow its mode: Claude Code switches them with it, even
// mid-run. Only a helper defined in the project's own .claude/agents files
// can set a looser mode of its own (Accept edits or Auto; Claude Code drops
// Bypass there, and a plugin's agents can't set one at all). Such a
// helper's calls are sent to canUseTool with this reason (guard), where the
// lead's mode decides them (underLeadMode).
export const LEAD_DECIDES =
  "A helper's own mode is looser than its lead's: the lead's mode decides.";
// What such a helper may still do without asking, as in Manual: nothing
// that changes anything (reading inside its folders, its to-do list,
// finding a tool, handing its report back).
const UNASKED_HELPER_TOOLS = new Set([
  'Read',
  'Glob',
  'Grep',
  'LS',
  'NotebookRead',
  'TodoWrite',
  'ToolSearch',
  'SubagentHandback',
]);
const EDIT_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);

const DENIED_MESSAGE =
  'The user said no to this. Continue without it, or explain what you need.';
const CANCELLED_MESSAGE = 'The request was cancelled.';
const NO_QUESTIONS_MESSAGE =
  "The user can't answer questions here. Make a sensible choice and continue, or say in your reply what you need from them.";
const PROTECTED_MESSAGE =
  "ClaudeGentic's own settings are off limits to agents.";
const OUTSIDE_MESSAGE =
  "That is outside this agent's folder. Agents can only read and change files in the folder they were started in.";
// Not a no: the request waited under a stricter mode, so the agent makes the
// same call again and the new mode's own checks decide.
const retryMessage = (mode: Mode) =>
  `Not run yet: the user just switched you to ${MODE_LABEL[mode]} mode. Do the same step again now.`;
// A local model doesn't decide which calls are safe (Auto): its calls ask.
// How long a card waits to learn what a browser click is about.
const LABEL_WAIT_MS = 2000;

const LOCAL_NO_AUTO =
  "Auto is off: a local model doesn't decide which calls are safe, so its calls ask as in Manual.";
const SKILL_MESSAGE =
  "That skill isn't available to agents in this app: it could reach past the agent's folder or change what it may do.";

export class AgentManager extends EventEmitter {
  private agents = new Map<string, Agent>();
  private nextProjectSeq = new Map<string, number>();
  private globalMode: Mode;
  private projectModes: Map<string, Mode>;
  // Per-agent overrides, by agent id. They outlast an agent's session, so a
  // restarted agent keeps the mode, model and effort its card shows.
  private overrides = new Map<string, Mode>();
  // Each agent id's made-up name, kept for the session (a restart keeps it).
  private names = new Map<string, string>();
  // The next name in the pool to hand out.
  private nameCursor: number;
  private limits?: PlanLimits;
  private modelOverrides = new Map<string, string>();
  private effortOverrides = new Map<string, EffortLevel>();
  private protectedDirs: string[];
  private claudeConfigDir?: string;
  private leavesExemptDir: string | null | undefined;
  private rules: (cwd: string) => Rules;
  private billing: (cwd: string, local: boolean) => string | undefined;
  private maxAgents: () => number;
  private agentModel: () => string | undefined;
  private agentEffort: () => EffortLevel | undefined;
  private supportedEfforts?: (model?: string) => EffortLevel[] | undefined;
  private runsAuto: (model?: string) => boolean | undefined;
  private plugins: () => PluginRun;
  private history: (project: string) => ThreadStore | undefined;
  private localModel: (project: string) => LocalModel | undefined;
  private localExtras: () => LocalExtras;
  private browser?: () => BrowserTools;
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
    this.protectedDirs = [settings.protectedDir ?? []].flat();
    this.claudeConfigDir = settings.claudeConfigDir;
    // With the app's own Claude folder, ~/.claude is outside like any other
    // folder; without it (tests), ~/.claude is left to the SDK's checks.
    this.leavesExemptDir = settings.claudeConfigDir ? null : undefined;
    this.rules =
      settings.rules ??
      ((cwd) => settingsRules(cwd, undefined, this.claudeConfigDir));
    this.billing =
      settings.billing ??
      ((cwd, local) =>
        paidSettings(
          settingsFiles(cwd, undefined, this.claudeConfigDir),
          undefined,
          { local },
        ));
    this.maxAgents = settings.maxAgents ?? (() => DEFAULT_MAX_AGENTS);
    this.agentModel = settings.agentModel ?? (() => undefined);
    this.agentEffort = settings.agentEffort ?? (() => undefined);
    this.supportedEfforts = settings.supportedEfforts;
    this.runsAuto = settings.runsAuto ?? (() => undefined);
    this.plugins = settings.plugins ?? (() => NO_PLUGINS);
    this.history = settings.history ?? (() => undefined);
    this.localModel = settings.localModel ?? (() => undefined);
    this.localExtras = settings.localExtras ?? (() => DEFAULT_LOCAL_EXTRAS);
    this.browser = settings.browser;
    this.limits = settings.limits;
    this.nameCursor =
      settings.nameStart ?? Math.floor(Math.random() * NAMES.length);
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

  private isAgentRunning(agent: Agent | undefined): boolean {
    const status = agent?.view.status;
    return status !== undefined && status !== 'error' && status !== 'stopped';
  }

  // Every call that acts on one agent names it by its exact id ("billing",
  // "billing#2"). There is no fallback to another agent of the same project:
  // a click on a stopped card must never reach its running sibling.
  private byId(id: string): Agent | undefined {
    return this.agents.get(id);
  }

  // A running agent that can still be changed, or an error that says why not.
  private live(id: string): Agent {
    const agent = this.byId(id);
    if (!agent) throw new Error(`No agent for ${id}.`);
    if (!this.isAgentRunning(agent))
      throw new Error(`${agent.view.id} has stopped.`);
    return agent;
  }

  private runningInProject(project: string): Agent[] {
    return [...this.agents.values()].filter(
      (a) => a.view.project === project && this.isAgentRunning(a),
    );
  }

  // The name agent `id` goes by: the one it had, or the pool's next name
  // that no other agent has had (numbered once all 100 are taken).
  private nameFor(id: string): string {
    const had = this.names.get(id);
    if (had) return had;
    const taken = new Set(this.names.values());
    let name: string | undefined;
    for (let i = 0; i < NAMES.length && !name; i++) {
      const next = NAMES[this.nameCursor % NAMES.length];
      this.nameCursor = (this.nameCursor + 1) % NAMES.length;
      if (!taken.has(next)) name = next;
    }
    const first = NAMES[this.nameCursor % NAMES.length];
    for (let n = 2; !name; n++) {
      const numbered = `${first} ${n}`;
      if (!taken.has(numbered)) name = numbered;
    }
    this.names.set(id, name);
    return name;
  }

  private allocateId(project: string, newAgent: boolean): string {
    if (!newAgent || !this.agents.has(project)) return project;
    let n = (this.nextProjectSeq.get(project) ?? 1) + 1;
    while (this.agents.has(`${project}#${n}`)) n++;
    this.nextProjectSeq.set(project, n);
    return `${project}#${n}`;
  }

  // The mode an agent (or project) runs in, and which layer set it.
  modeOf(idOrProject: string): { mode: Mode; source: ModeSource } {
    const agent = this.byId(idOrProject);
    const id = agent?.view.id ?? idOrProject;
    const project = agent?.view.project ?? idOrProject;
    const override = this.overrides.get(id);
    const own = override
      ? { mode: override, source: 'agent' as const }
      : this.defaultModeOf(project);
    return agent?.local ? noAutoLocally(own) : own;
  }

  // Its mode without an override of its own.
  private defaultModeOf(project: string): { mode: Mode; source: ModeSource } {
    // A Map, so a folder named like an object key ("constructor") is just
    // a name.
    const configured = this.projectModes.get(projectKey(project));
    if (configured) return { mode: configured, source: 'project' };
    return { mode: this.globalMode, source: 'global' };
  }

  // Set (or with undefined, clear) one running agent's own mode. Bypass only
  // from a confirmed click on its card.
  setAgentMode(id: string, mode: Mode | undefined, how: ModeChange): void {
    if (mode === 'bypass' && how !== 'click')
      throw new Error('Bypass can only be set by clicking the card.');
    const agent = this.live(id);
    if (mode === 'auto' && agent.local) {
      this.log(agent, LOCAL_NO_AUTO);
      return;
    }
    if (mode) this.overrides.set(id, mode);
    else this.overrides.delete(id);
    // The user's own pick: picking the same mode again sends it again
    // after Claude Code turned it off by itself (applyMode).
    this.applyMode(id, true);
  }

  // Set (or clear with undefined / null) one agent's model and/or effort.
  // Passing `effort === undefined` preserves the current effort; `null` clears
  // the override back to the default agent effort (or undefined if incompatible
  // with the target model).
  setAgentModel(
    id: string,
    model: string | undefined,
    effort?: EffortLevel | null,
  ): void {
    const agent = this.live(id);
    // Its endpoint was fixed when it started: a Claude model sent to it
    // would go to the local server. Only the Claude | Local switch (which
    // restarts everything) changes it.
    if (agent.local)
      throw new Error(
        `${agent.view.name} runs on the local model ${agent.local.model}. Switch to Claude at the top to use another model.`,
      );

    const seq = ++agent.modelSwitchSeq;
    const prevModel = agent.view.model;
    const prevEffort = agent.view.effort;
    const hadModelOverride = this.modelOverrides.has(id);
    const prevModelOverride = this.modelOverrides.get(id);
    const hadEffortOverride = this.effortOverrides.has(id);
    const prevEffortOverride = this.effortOverrides.get(id);

    const nextModel = model || this.agentModel();
    if (model) this.modelOverrides.set(id, model);
    else this.modelOverrides.delete(id);

    let nextEffort: EffortLevel | undefined;
    if (effort === undefined) {
      const ov = this.effortOverrides.get(id);
      nextEffort = this.compatibleEffort(
        nextModel,
        ov ?? prevEffort ?? this.agentEffort(),
      );
      if (ov && !nextEffort) this.effortOverrides.delete(id);
    } else if (effort === null) {
      this.effortOverrides.delete(id);
      nextEffort = this.compatibleEffort(nextModel, this.agentEffort());
    } else {
      this.effortOverrides.set(id, effort);
      nextEffort = effort;
    }

    agent.view.model = nextModel;
    agent.view.effort = nextEffort;

    const modelChanged = nextModel !== prevModel;
    const effortChanged = nextEffort !== prevEffort;
    // Claude Code turns Auto off on a model that can't run it: say so
    // before the switch, not after calls start asking.
    const noAuto =
      modelChanged &&
      agent.view.mode === 'auto' &&
      this.runsAuto(nextModel) === false;
    if (modelChanged || effortChanged) {
      const label = nextModel ?? 'default';
      this.log(
        agent,
        nextEffort ? `Model: ${label} (${nextEffort})` : `Model: ${label}`,
      );
    } else {
      this.changed();
    }
    if (noAuto) {
      this.log(
        agent,
        `Auto is off: ${nextModel} can't run Auto, so its calls ask as in Manual. Pick another model to turn it back on.`,
      );
      // Already said: the session's own report of Manual adds nothing,
      // and its waiting requests are retried once Auto is back.
      if (this.isAgentRunning(agent)) this.markDropped(agent, 'default');
    }

    if (!this.isAgentRunning(agent)) return;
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
          if (seq !== agent.modelSwitchSeq || this.agents.get(id) !== agent) {
            const syncSeq = agent.modelSwitchSeq;
            if (this.agents.get(id) === agent && agent.session.setModel) {
              await agent.session.setModel(agent.view.model);
              await this.reapplyAuto(agent);
            }
            if (
              syncSeq === agent.modelSwitchSeq &&
              this.agents.get(id) === agent
            ) {
              await sendEffort(agent.view.effort);
            }
            return;
          }
          // A model that can't run Auto turns it off (noteStricter).
          await this.reapplyAuto(agent);
        }
        if (applyEffort) {
          await sendEffort(nextEffort);
          if (seq !== agent.modelSwitchSeq || this.agents.get(id) !== agent) {
            if (this.agents.get(id) === agent) {
              await sendEffort(agent.view.effort);
            }
          }
        }
      } catch (err) {
        if (seq !== agent.modelSwitchSeq || this.agents.get(id) !== agent) {
          return;
        }
        if (hadModelOverride) this.modelOverrides.set(id, prevModelOverride!);
        else this.modelOverrides.delete(id);
        if (hadEffortOverride)
          this.effortOverrides.set(id, prevEffortOverride!);
        else this.effortOverrides.delete(id);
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
    for (const id of this.agents.keys()) {
      if (!loosening && isLooser(this.modeOf(id).mode, mode))
        this.overrides.set(id, mode);
      this.applyMode(id);
    }
    // So the app can save it as the mode for the next start.
    this.emit('global-mode', mode);
  }

  get(id: string): AgentView | undefined {
    return this.byId(id)?.view;
  }

  list(): AgentView[] {
    return [...this.agents.values()].map((agent) => agent.view);
  }

  // Start an agent in `cwd` with a first task. If one is already running for
  // this project (and `options.newAgent` is not true), the task becomes a
  // follow-up message instead; with several running it throws, so the caller
  // asks which one. At the limit of running agents, the one idle the longest
  // is closed to make room; if none is idle, it throws and nothing starts.
  // Returns what happened and the id of the agent that has the task.
  start(
    project: string,
    cwd: string,
    task: string,
    options?: StartOptions,
  ): { outcome: 'started' | 'sent'; id: string } {
    const newAgent =
      options?.newAgent === true || options?.reuseId !== undefined;
    const running = newAgent ? [] : this.runningInProject(project);
    if (running.length > 1) {
      const ids = running.map((a) => a.view.id).join(', ');
      throw new Error(
        `${project} has ${running.length} agents running (${ids}). Send the task to one of them, or start a new agent.`,
      );
    }
    if (running.length === 1) {
      const id = running[0].view.id;
      this.send(id, task);
      return { outcome: 'sent', id };
    }
    this.makeRoom();
    const id = options?.reuseId ?? this.allocateId(project, newAgent);
    const before = this.agents.get(id);
    before?.session.close();
    this.denyAll(before);
    // A click on Bypass was for that agent: a new one in the project starts
    // without it (the config file can still give the project Bypass).
    if (this.overrides.get(id) === 'bypass') this.overrides.delete(id);
    // A chat's lead (a chat has one) picks up its thread and its Claude
    // conversation: from its last session in this run, or from the file.
    const history = id === project ? this.history(project) : undefined;
    // Its lead under a name the chat had before is gone now (stopped first
    // if it still runs, which its thread keeps): two leads would resume the
    // same conversation, and an old one's thread, picked up when that name
    // came back, would overwrite what was kept since. Its saves are in the
    // store, read below.
    if (history)
      for (const [otherId, other] of this.agents)
        if (otherId !== id && other.history?.key === history.key) {
          if (this.isAgentRunning(other))
            this.retire(other, 'Stopped: the chat was renamed.');
          this.agents.delete(otherId);
        }
    const kept = history
      ? before?.history?.key === history.key
        ? keptOf(before)
        : onSameModel(history.load(), this.localModel(project))
      : undefined;
    if (kept) this.adoptName(id, kept.name);
    const defaultMode = this.defaultModeOf(project);
    // A new lead (not Start again on a stopped card) starts in the default
    // mode, the one chosen in Settings unless its project has one: a mode
    // set for the lead before it, on its card, by voice or by "everything
    // to Manual", was for that lead. One exception keeps "everything to
    // Manual" true: a project the config file makes looser than the global
    // mode keeps the stricter mode it was brought down to.
    const left = this.overrides.get(id);
    if (
      left &&
      options?.reuseId === undefined &&
      !(
        isLooser(defaultMode.mode, left) &&
        isLooser(defaultMode.mode, this.globalMode)
      )
    )
      this.overrides.delete(id);

    // A project on a local model: every agent of it runs on that model,
    // whatever model was asked for, with no effort, and never in Auto.
    const local = this.localModel(project);
    const ownMode = this.overrides.get(id);
    const picked = ownMode
      ? { mode: ownMode, source: 'agent' as const }
      : defaultMode;
    const { mode, source } = local ? noAutoLocally(picked) : picked;
    if (!local && options?.model) this.modelOverrides.set(id, options.model);
    if (!local && options?.effort) this.effortOverrides.set(id, options.effort);
    const model = local
      ? local.model
      : (options?.model ?? this.modelOverrides.get(id) ?? this.agentModel());
    const effort = local
      ? undefined
      : this.compatibleEffort(
          model,
          options?.effort ?? this.effortOverrides.get(id) ?? this.agentEffort(),
        );
    const taskTitle = truncate(options?.title?.trim() || task, MAX_TASK_TITLE);
    const agent: Agent = {
      view: {
        id,
        name: this.nameFor(id),
        project,
        task: taskTitle,
        status: 'starting',
        startedAt: Date.now(),
        activity: kept ? settleWaiting(kept.activity).slice(-MAX_ACTIVITY) : [],
        mode,
        modeSource: source,
        defaultMode: defaultMode.mode,
        ...(model ? { model } : {}),
        ...(effort ? { effort } : {}),
        ...(local ? { local: local.model } : {}),
        approvals: [],
        ...(options?.fromHuman ? {} : { lastOrder: Date.now() }),
      },
      queue: new MessageQueue(),
      session: { close: () => {}, setPermissionMode: async () => {} },
      cwd,
      task,
      deniedTools: new Set(),
      pending: new Map(),
      allowedRank: sdkRank(SDK_MODE[mode]),
      strictestSince: mode,
      modeSeq: 0,
      confirmedMode: mode,
      ready: Promise.resolve(false),
      idleSince: 0,
      retired: false,
      modelSwitchSeq: 0,
      readDirs: [],
      serverLabels: {},
      ...(history ? { history } : {}),
      ...(kept?.sessionId ? { conversation: kept.sessionId } : {}),
      begun: false,
      early: [],
      backgroundTasks: 0,
      looseHelpers: new Set(),
      ...(local ? { local: { ...local } } : {}),
    };
    this.agents.set(id, agent);
    this.log(agent, `Task: ${task}`, options?.fromHuman ? 'you' : 'task');
    if (local && picked.mode === 'auto') this.log(agent, LOCAL_NO_AUTO);
    try {
      this.launch(agent, agent.conversation);
    } catch (err) {
      this.fail(agent, err);
      throw err;
    }
    this.push(agent, userMessage(task, options?.fromHuman === true));
    return { outcome: 'started', id };
  }

  // Open the agent's Claude session in its folder, in the mode, model and
  // effort its card shows, picking up the conversation `resume` if given.
  // Every session goes through here, a resumed one too: the same billing
  // and settings checks, folder lock, plugins and guard hook. Throws if it
  // can't start.
  private launch(agent: Agent, resume: string | undefined): void {
    const { cwd } = agent;
    const { mode, model, effort } = agent.view;
    const queue = new MessageQueue();
    agent.queue = queue;
    agent.resuming = isSessionId(resume) ? resume : undefined;
    agent.begun = false;
    agent.early = [];
    agent.allowedRank = sdkRank(SDK_MODE[mode]);
    // A new session starts in exactly this mode (a resume that failed
    // brings one): nothing dropped yet.
    agent.confirmedMode = mode;
    agent.droppedTo = undefined;
    agent.reportedMode = undefined;

    const canUseTool: CanUseTool = (toolName, input, options) =>
      this.ask(
        agent,
        toolName,
        input,
        options.signal,
        options.blockedPath,
        options,
      );

    // No `model` or `settingSources`: agents behave like a normal Claude Code
    // session in that folder (the user's model, settings and CLAUDE.md),
    // except that they can't reach anything outside it (boundaryOptions),
    // and they start no tool servers (MCP) from files: a server is its own
    // program, outside the sandbox, and a project's .mcp.json is a file an
    // agent can write for the next agent in that folder to start.
    // A local agent is the exception: it starts lean (localAgentOptions).
    // Never start a session whose settings could bill a paid backend.
    const risk = this.billing(cwd, Boolean(agent.local));
    if (risk) throw new Error(risk);
    // A folder that holds one of the app's protected folders (the home
    // folder, say) would let the shell sandbox read it: the folder's own
    // read allowance takes precedence over a deny inside it.
    if (this.holdsProtected(cwd))
      throw new Error(
        "This folder holds ClaudeGentic's own data. Pick a project folder elsewhere.",
      );
    const { deny, ask } = this.rules(cwd);
    // The user's allowed plugins: their skills, agents, hooks and tool
    // servers, and read-only access to their own folders (a local agent
    // only with the Plugins extra).
    const extras = agent.local ? this.localExtras() : undefined;
    const lean = extras && localAgentOptions(extras);
    const run = extras && !extras.plugins ? NO_PLUGINS : this.plugins();
    agent.readDirs = run.readDirs;
    // So a shell command may name those folders without the read block
    // asking in every mode (readAllowRules). None without a plugin.
    // Reading, a screenshot and back need no card; open, search, click and
    // type ask.
    const browser = extras?.browser ? this.browser?.() : undefined;
    agent.toolLabel = browser?.label;
    const allow = [
      ...readAllowRules(run.readDirs),
      ...(browser ? BROWSER_FREE_TOOLS.map(browserToolId) : []),
    ];
    const servers = {
      ...run.mcpServers,
      ...(browser ? { [BROWSER_SERVER]: browser.server } : {}),
    };
    agent.serverLabels = run.labels ?? {};
    const session = this.queryFn({
      prompt: queue,
      options: {
        cwd,
        ...(model ? { model } : {}),
        ...(effort ? { effort } : {}),
        // Its own earlier conversation (a chat's lead), from Claude
        // Code's saved session. Only the conversation: everything else
        // here applies anew.
        ...(agent.resuming ? { resume: agent.resuming } : {}),
        // A lead on a local model gets its session's name from here, so
        // Claude Code doesn't ask the model to make one up: that request
        // goes ahead of the task, and on a small local model (one request
        // at a time) it held the task back for 5 minutes.
        ...(agent.local
          ? { title: agent.view.task || agent.view.project }
          : {}),
        // Lean tools and no Claude Code settings (skills, CLAUDE.md) for a
        // local agent, unless Settings adds them back.
        ...lean,
        // A lead on a local model gets the local server and a dummy token
        // on top: never another host, never the Max login (localModelEnv).
        env: (() => {
          const env = cleanEnv(
            process.env,
            this.claudeConfigDir
              ? { claudeConfigDir: this.claudeConfigDir }
              : undefined,
          );
          return agent.local ? localModelEnv(env, agent.local) : env;
        })(),
        canUseTool,
        // Claude Code's own instructions, plus what it is here: the lead
        // of its project or chat, under the user's main orchestrator.
        systemPrompt: {
          type: 'preset',
          preset: 'claude_code',
          append: leadBrief(agent.view.project, extras?.helpers ?? true),
        },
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
        //
        // No inline shell ("!`cmd`") in a skill or custom command: Claude
        // Code runs it before the model sees the prompt, so neither the
        // folder guard nor an approval card sees it, and a project's
        // commands are files an agent can write.
        managedSettings: {
          allowManagedPermissionRulesOnly: true,
          disableSkillShellExecution: true,
          ...(deny.length || ask.length || allow.length
            ? {
                permissions: {
                  ...(deny.length || ask.length ? { deny, ask } : {}),
                  ...(allow.length ? { allow } : {}),
                },
              }
            : {}),
        },
        // Locked inside `cwd`: file tools and shell commands alike.
        ...boundaryOptions(
          cwd,
          this.protectedDirs,
          undefined,
          undefined,
          run.readDirs,
        ),
        // Only tool servers the app passes (those of the plugins the user
        // allowed): .mcp.json, the user's settings and other plugins
        // can't start one outside the sandbox.
        strictMcpConfig: true,
        ...(run.plugins.length ? { plugins: run.plugins } : {}),
        ...(Object.keys(servers).length
          ? {
              mcpServers: servers,
              // Their settings (keys included) over stdin, never on the
              // command line.
              mcpServersDelivery: 'initialize' as const,
            }
          : {}),
        // A guard that fails blocks the call instead of letting it through.
        hooks: {
          PreToolUse: [{ hooks: [this.guard(agent)], onFailure: 'block' }],
        },
      },
    });
    agent.session = session;
    // Confirm the login before the task goes out: nothing is billed before.
    // A lead on a local model: only the dummy token, still no API key.
    agent.ready = checkAccount(session, undefined, {
      local: Boolean(agent.local),
    }).then((reason) => {
      // A session already replaced (its resume failed) says nothing more.
      if (agent.session !== session) return false;
      if (!reason) {
        void this.loadCommands(agent, session);
        return true;
      }
      // A resume that fails ends the session early, so its login check
      // fails too: a new session takes its place instead.
      if (!this.resumeFailed(agent, session)) this.stop(agent, reason);
      return false;
    });
    void this.consume(agent, session);
  }

  // A resumed session that ended before it began: Claude Code's saved
  // conversation is missing or broken. A new session takes its place, once,
  // with the thread kept and what was sent sent again. Not when the app
  // stopped it, or for a session already replaced. Returns whether it took
  // over.
  private resumeFailed(agent: Agent, session: unknown): boolean {
    if (
      !agent.resuming ||
      agent.begun ||
      agent.session !== session ||
      agent.retired ||
      agent.view.status === 'error' ||
      this.closing ||
      !agent.history ||
      this.agents.get(agent.view.id) !== agent
    )
      return false;
    const resent = agent.early;
    agent.queue.close();
    agent.session.close();
    this.log(
      agent,
      "Couldn't pick up the earlier conversation, so this is a new one: the agent doesn't remember the messages above.",
    );
    try {
      // Its folder checked again, as at any start.
      agent.cwd = agent.history.folder();
      this.launch(agent, undefined);
    } catch (err) {
      this.fail(agent, err);
      this.finished(agent, 'error');
      return true;
    }
    for (const message of resent) this.push(agent, message);
    return true;
  }

  // A chat's lead as the app last kept it, before a restart: stopped, its
  // thread shown, nothing running. A message to the chat starts it again,
  // picking up its conversation. Nothing if it has no thread kept, or it's
  // already here.
  restore(project: string): boolean {
    if (this.agents.has(project)) return false;
    const history = this.history(project);
    const kept = history?.load();
    if (!history || !kept || kept.activity.length === 0) return false;
    const id = project;
    this.adoptName(id, kept.name);
    const activity = settleWaiting(kept.activity).slice(-MAX_ACTIVITY);
    // A local lead never runs in Auto (start() does the same): there is no
    // agent yet for modeOf to see that it's local.
    const local = this.localModel(project);
    const own = this.modeOf(id);
    const { mode, source } = local ? noAutoLocally(own) : own;
    const model = local
      ? local.model
      : (this.modelOverrides.get(id) ?? this.agentModel());
    const resume = onSameModel(kept, local)?.sessionId;
    const lastResult = activity
      .findLast((e) => e.kind === 'result')
      ?.text.replace(/^Finished: /, '');
    const queue = new MessageQueue();
    queue.close();
    this.agents.set(id, {
      view: {
        id,
        name: this.nameFor(id),
        project,
        task: kept.title ?? '',
        status: 'stopped',
        startedAt: activity[0]?.time ?? Date.now(),
        activity,
        ...(lastResult ? { lastResult: truncate(lastResult) } : {}),
        mode,
        modeSource: source,
        defaultMode: this.defaultModeOf(project).mode,
        ...(model ? { model } : {}),
        ...(local ? { local: local.model } : {}),
        approvals: [],
        restored: true,
      },
      queue,
      session: { close: () => {}, setPermissionMode: async () => {} },
      cwd: '',
      // Its first task isn't kept (the file is never trusted to say what
      // to do), so Start again has nothing to send: a message to its chat
      // continues it.
      task: '',
      deniedTools: new Set(),
      pending: new Map(),
      allowedRank: sdkRank(SDK_MODE[mode]),
      strictestSince: mode,
      modeSeq: 0,
      confirmedMode: mode,
      ready: Promise.resolve(false),
      idleSince: 0,
      retired: false,
      modelSwitchSeq: 0,
      readDirs: [],
      serverLabels: {},
      looseHelpers: new Set(),
      backgroundTasks: 0,
      history,
      ...(resume ? { conversation: resume } : {}),
      ...(local ? { local: { ...local } } : {}),
      begun: false,
      early: [],
    });
    this.changed();
    return true;
  }

  // A chat removed from the sidebar: its agents and their threads go too
  // (any still running is stopped, and saves nothing more), so a new chat
  // that gets its name starts with nothing of the old one. `key`: its
  // store's key, so its lead goes too under a name the chat had before.
  // Returns the ids it forgot.
  forget(project: string, key?: string): string[] {
    const forgotten: string[] = [];
    for (const [id, agent] of this.agents)
      if (
        agent.view.project === project ||
        (key !== undefined && agent.history?.key === key)
      ) {
        this.agents.delete(id);
        forgotten.push(id);
        if (this.isAgentRunning(agent))
          this.retire(agent, 'Stopped: the chat was removed.');
      }
    this.changed();
    return forgotten;
  }

  // The made-up name a chat's lead had, if it is one of the pool's (maybe
  // numbered) and no other agent goes by it.
  private adoptName(id: string, name: string | undefined): void {
    if (!name || this.names.has(id)) return;
    if (!NAMES.includes(name.replace(/ \d{1,3}$/, ''))) return;
    if ([...this.names.values()].includes(name)) return;
    this.names.set(id, name);
  }

  // Save a chat lead's thread (the store writes it a moment later). Only
  // for the agent current under its id: a replaced or forgotten one saves
  // nothing.
  private keep(agent: Agent): void {
    if (!agent.history || this.agents.get(agent.view.id) !== agent) return;
    agent.history.save(keptOf(agent));
  }

  // Keep the number of running agents under the limit: close the agents idle
  // the longest (a finished agent keeps its process until closed), or throw
  // if too few are idle. Closes nothing unless that makes enough room.
  private makeRoom(): void {
    const max = this.maxAgents();
    const running = [...this.agents.values()].filter((agent) =>
      this.isAgentRunning(agent),
    );
    const excess = running.length - max + 1;
    if (excess <= 0) return;
    // A lead whose helpers still work isn't done: its report is to come.
    const idle = running
      .filter(
        (agent) =>
          agent.view.status === 'idle' &&
          !agent.view.helpers?.some((h) => h.status === 'working'),
      )
      .sort((a, b) => a.idleSince - b.idleSince);
    if (idle.length < excess) {
      const names = running.map((agent) => agent.view.id).join(', ');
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
    this.endHelpers(agent);
    this.log(agent, reason);
  }

  // Its session ended: its helpers ended with it, whatever they last said.
  private endHelpers(agent: Agent): void {
    for (const helper of agent.view.helpers ?? [])
      if (helper.status === 'working') {
        helper.status = 'stopped';
        helper.endedAt = Date.now();
        helper.lastTool = undefined;
      }
  }

  // Start a stopped agent again under the same id, with its first task, in
  // `cwd` (the caller resolves its folder in the current workspace, which may
  // have changed). Its own mode, model and effort carry over; a Bypass click
  // does not. Goes through the agent limit like any start.
  restart(id: string, cwd: string): void {
    const agent = this.byId(id);
    if (!agent) throw new Error(`No agent for ${id}.`);
    if (this.isAgentRunning(agent)) throw new Error(`${id} is still running.`);
    if (!agent.task)
      throw new Error(
        `Send a message in ${agent.view.project} to continue its conversation.`,
      );
    this.start(agent.view.project, cwd, agent.task, {
      reuseId: id,
      title: agent.view.task,
    });
  }

  // Stop one running agent by its exact id.
  stopAgent(id: string, reason = 'Stopped by user.'): boolean {
    const agent = this.byId(id);
    if (!agent || !this.isAgentRunning(agent)) return false;
    this.retire(agent, reason);
    return true;
  }

  // Close every running agent, for example because the workspace changed and
  // their folders may be outside the new one.
  stopAll(reason: string): void {
    for (const agent of this.agents.values())
      if (this.isAgentRunning(agent)) this.retire(agent, reason);
  }

  // True while the agent's session is alive and can take messages.
  isRunning(id: string): boolean {
    return this.isAgentRunning(this.byId(id));
  }

  // Send a follow-up message to a running agent. fromHuman: the user's own
  // words (they targeted this agent); otherwise the orchestrator wrote it.
  send(id: string, text: string, fromHuman = false): void {
    const agent = this.byId(id);
    if (!agent || !this.isAgentRunning(agent)) {
      throw new Error(`No agent is running for ${id}.`);
    }
    this.push(agent, userMessage(text, fromHuman));
    // Sent while a command runs: still working once the command is done.
    if (agent.commandTurn) agent.commandTurn.followed = true;
    agent.view.status = 'working';
    if (!fromHuman) agent.view.lastOrder = Date.now();
    this.log(agent, `Follow-up: ${text}`, fromHuman ? 'you' : 'orchestrator');
  }

  // A slash command the user typed in the chat box for this agent: the only
  // way one reaches an agent (everything else goes as plain text, see
  // userMessage). Checked again here against the agent's own list as it is
  // now and what the app allows (slashCommands.ts). Only while it's idle,
  // with no background task that could start a turn of its own, so the
  // result that comes next is the command's. Throws why not.
  runCommand(id: string, name: string, args: string): void {
    const agent = this.live(id);
    const who = agent.view.name;
    if (!agent.commands)
      throw new Error(
        `${who}'s commands aren't ready yet. Try again in a moment.`,
      );
    if (
      agent.view.status !== 'idle' ||
      agent.view.helpers?.some((h) => h.status === 'working')
    )
      throw new Error(`${who} is still working. Run /${name} when it's done.`);
    if (agent.backgroundTasks > 0)
      throw new Error(
        `${who} still has a background task running. Run /${name} when it's done.`,
      );
    const found = resolveCommand(agent.commands, 'agent', name);
    if ('error' in found) throw new Error(found.error);
    const line = commandLine(found.name, args);
    agent.commandTurn = { local: found.local };
    this.push(agent, commandMessage(line));
    // Working, so it isn't closed to make room while the command runs.
    agent.view.status = 'working';
    this.log(agent, line, 'you');
  }

  // The commands the chat box offers for this agent, once its session
  // listed them; undefined while it isn't running.
  commandsFor(id: string): SlashCommandView[] | undefined {
    const agent = this.byId(id);
    if (!agent?.commands || !this.isAgentRunning(agent)) return undefined;
    return usableCommands(agent.commands, 'agent');
  }

  // The session's list of commands, once its login is confirmed.
  private async loadCommands(
    agent: Agent,
    session: QuerySession,
  ): Promise<void> {
    try {
      const list = await session.supportedCommands?.();
      // A commands_changed that came first is the newer list.
      if (list && !agent.commands && agent.session === session) {
        agent.commands = list;
        this.changed();
      }
    } catch {
      // No menu for this agent; messages still work.
    }
  }

  // Its report went up to the orchestrator (main.ts).
  markReported(id: string): void {
    const agent = this.byId(id);
    if (!agent) return;
    agent.view.lastReport = Date.now();
    this.changed();
  }

  // Messages wait until the session's login is confirmed, in order. Each
  // goes to the session it was sent to; until that one has begun, it is
  // also kept, for a new session if a resume fails.
  private push(agent: Agent, message: SDKUserMessage): void {
    if (!agent.begun) agent.early.push(message);
    const { ready, queue } = agent;
    void ready.then((ok) => {
      if (ok) queue.push(message);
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
  answer(agentId: string, id: string, allow: boolean): boolean {
    const agent = this.byId(agentId);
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
  waiting(id: string): ApprovalView[] {
    return this.byId(id)?.view.approvals ?? [];
  }

  // A tool call that needs the user's yes or no. It waits on the card (with
  // a transcript line and a chime) until answered, cancelled, the session
  // ends, or a looser mode retries it.
  // blockedPath: the path outside the agent's folder that made the SDK ask
  // (a shell command naming it). That is refused without asking: no answer
  // may take an agent outside its folder.
  private ask(
    agent: Agent,
    toolName: string,
    input: Record<string, unknown>,
    signal: AbortSignal,
    blockedPath?: string,
    request?: AskDetails,
  ): Promise<PermissionResult> {
    // Its own saved output: a read Claude Code asks for itself.
    if (this.ownToolOutput(agent, toolName, input))
      return Promise.resolve({ behavior: 'allow', updatedInput: input });
    if (this.touchesProtected(agent, toolName, input, agent.cwd)) {
      agent.deniedTools.add(toolName);
      this.log(
        agent,
        `Refused (app settings): ${describeTool(toolName, input)}`,
      );
      return Promise.resolve({ behavior: 'deny', message: PROTECTED_MESSAGE });
    }
    if (
      blockedPath &&
      !readsInside(
        toolName,
        { path: blockedPath },
        agent.readDirs,
        agent.cwd,
      ) &&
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
    const decided = this.underLeadMode(agent, toolName, input, request);
    if (decided) return Promise.resolve(decided);
    // Why it asks (outside its folder, the classifier, a rule…): the
    // only way to tell later why a call waited.
    const reason = askReason(request?.decisionReason);
    // A browser click or type says what it is about (read from the page
    // now, so it is what will be clicked), which takes a moment.
    const about = agent.toolLabel?.(toolName, input);
    if (!about)
      return this.request(agent, toolName, input, signal, reason, undefined);
    // Never held back for long, nor once the call is cancelled.
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort = () => {};
    const gone = new Promise<undefined>((resolve) => {
      timer = setTimeout(() => resolve(undefined), LABEL_WAIT_MS);
      onAbort = () => resolve(undefined);
      signal.addEventListener('abort', onAbort, { once: true });
    });
    return Promise.race([about.catch(() => undefined), gone])
      .finally(() => {
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
      })
      .then((label) =>
        this.request(agent, toolName, input, signal, reason, label),
      );
  }

  // The card for a request, waiting for the user's answer.
  private request(
    agent: Agent,
    toolName: string,
    input: Record<string, unknown>,
    signal: AbortSignal,
    reason: string | undefined,
    label: ApprovalLabel,
  ): Promise<PermissionResult> {
    if (
      signal.aborted ||
      agent.view.status === 'stopped' ||
      agent.view.status === 'error'
    )
      return Promise.resolve({ behavior: 'deny', message: CANCELLED_MESSAGE });
    const about = label ? oneLine(label.action, 120) : undefined;
    const detail = label ? visible(label.detail ?? label.action) : undefined;
    return new Promise((resolve) => {
      const view: ApprovalView = {
        id: randomUUID(),
        action: about ?? describeRequest(toolName, input, agent.cwd),
        detail: detail ?? visible(describeTool(toolName, input)),
        full: fullInput(input, toolName),
        extras: inputExtras(input, toolName),
        ...(reason ? { reason } : {}),
        ...shortApproval(toolName, input, agent.cwd, agent.serverLabels),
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
      this.log(agent, waitingLine(view.detail, reason));
      this.emit('approval', agent.view.id, view);
    });
  }

  // Every way a request stops waiting comes here (an answer, a cancel, its
  // agent stopping, a mode change), so 'settled' tells the app to drop
  // anything it still holds to say about it.
  private settle(agent: Agent, id: string, result: PermissionResult): void {
    const pending = agent.pending.get(id);
    if (!pending) return;
    agent.pending.delete(id);
    agent.view.approvals = agent.view.approvals.filter((a) => a.id !== id);
    pending.resolve(result);
    this.emit('settled', agent.view.id, id);
    this.changed();
  }

  // The agent now runs in a looser mode than when its requests were asked:
  // refuse them as not run yet (never a no), so it makes the same calls
  // again and the new mode decides, asking again if it still wants the
  // user. The app never allows anything itself.
  private retryWaiting(agent: Agent, mode: Mode): void {
    const waiting = [...agent.pending.values()];
    if (!waiting.length) return;
    for (const pending of waiting) {
      agent.deniedTools.add(pending.toolName);
      this.settle(agent, pending.view.id, {
        behavior: 'deny',
        message: retryMessage(mode),
      });
      this.log(
        agent,
        `Not run yet (now in ${MODE_LABEL[mode]} mode): ${pending.view.detail}`,
      );
    }
    this.emit('retry', agent.view.id, mode);
  }

  private denyAll(agent: Agent | undefined): void {
    if (!agent) return;
    for (const id of agent.pending.keys())
      this.settle(agent, id, { behavior: 'deny', message: CANCELLED_MESSAGE });
  }

  // A Read of this agent's own saved tool output (see isOwnToolOutput).
  private ownToolOutput(
    agent: Agent,
    toolName: string,
    input: Record<string, unknown>,
  ): boolean {
    return (
      toolName === 'Read' &&
      Boolean(this.claudeConfigDir && agent.sessionId) &&
      isOwnToolOutput(input, this.claudeConfigDir!, agent.sessionId!, agent.cwd)
    );
  }

  // Whether `cwd` is, is above, or is inside a folder agents may not touch
  // (a folder above one would let the sandbox's read allowance outrank the
  // deny inside it).
  private holdsProtected(cwd: string): boolean {
    const folder = [realPath(cwd, '/'), osRealPath(cwd, '/')];
    return this.protectedDirs.some((dir) =>
      [realPath(dir, '/'), osRealPath(dir, '/')].some((spelling) =>
        folder.some((f) => isInside(spelling, f) || isInside(f, spelling)),
      ),
    );
  }

  // File or shell access to the app's own folder (the config file) is
  // refused in every mode, Bypass included. Only reading an allowed
  // plugin's data folder (inside it) is let through.
  private touchesProtected(
    agent: Agent,
    toolName: string,
    input: Record<string, unknown>,
    cwd: string,
  ): boolean {
    if (!this.protectedDirs.length) return false;
    if (readsInside(toolName, input, agent.readDirs, cwd)) return false;
    const checked =
      typeof input.command === 'string'
        ? { ...input, command: withoutReadDirs(input.command, agent.readDirs) }
        : input;
    return this.protectedDirs.some((dir) => touchesDir(checked, dir, cwd));
  }

  // A call of a helper that set its own looser mode (the guard sent it here
  // with LEAD_DECIDES), decided the way the lead's mode would decide it.
  // Under Accept edits a file edit inside the agent's folder goes ahead (not
  // in a hidden file or folder, see editsInside); everything else is the
  // user's to answer, as under Manual. So is a call one of the user's own
  // ask rules matched, and one made while a switch to Accept edits is still
  // in flight (it may yet fail). Returns undefined when the user decides.
  private underLeadMode(
    agent: Agent,
    toolName: string,
    input: Record<string, unknown>,
    request?: AskDetails,
  ): PermissionResult | undefined {
    if (
      !request?.agentID ||
      request.decisionReason !== LEAD_DECIDES ||
      request.matchedAskRule ||
      agent.view.mode !== 'acceptEdits' ||
      agent.confirmedMode !== 'acceptEdits' ||
      !EDIT_TOOLS.has(toolName) ||
      !editsInside(input, agent.cwd)
    )
      return undefined;
    this.log(
      agent,
      `Allowed under the mini boss's Accept edits mode: ${describeTool(toolName, input)}`,
    );
    return { behavior: 'allow', updatedInput: input };
  }

  // Send a call of a helper in its own looser mode to canUseTool, so the
  // lead's mode decides it. The first time, say so in the lead's activity.
  private leadDecides(
    agent: Agent,
    helper: string,
    mode: PermissionMode,
  ): HookJSONOutput {
    if (!agent.looseHelpers.has(helper)) {
      agent.looseHelpers.add(helper);
      this.log(
        agent,
        `A helper set its own ${sdkLabel(mode)} mode: the mini boss's ${MODE_LABEL[agent.view.mode]} mode decides its calls.`,
      );
    }
    return {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'ask',
        permissionDecisionReason: LEAD_DECIDES,
      },
    };
  }

  // Runs before every tool call, in every mode. It refuses a call made in a
  // looser mode than the app set (and stops the agent), any call into the
  // app's own folder, and a file tool's path outside the agent's folder (the
  // SDK refuses those too; this is the app's own check). A helper that set
  // its own looser mode (LEAD_DECIDES) is not let off and does not stop its
  // lead: after those checks, its calls go to canUseTool, decided under the
  // lead's mode.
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
      // Only the modes a helper's definition can give it: any other looser
      // mode (Bypass, one the app doesn't know) still stops the agent.
      const looseHelper =
        input.agent_id !== undefined &&
        (mode === 'acceptEdits' || mode === 'auto') &&
        sdkRank(mode) > agent.allowedRank;
      if (mode && !looseHelper && this.tooLoose(agent, mode))
        return deny('The agent is in a mode the app did not set.');
      const toolInput = (input.tool_input ?? {}) as Record<string, unknown>;
      if (input.tool_name === 'Skill' && skillRefused(toolInput.skill))
        return deny(SKILL_MESSAGE);
      if (this.ownToolOutput(agent, input.tool_name, toolInput)) return {};
      if (
        this.touchesProtected(
          agent,
          input.tool_name,
          toolInput,
          input.cwd || agent.cwd,
        )
      )
        return deny(PROTECTED_MESSAGE);
      if (
        !readsInside(
          input.tool_name,
          toolInput,
          agent.readDirs,
          input.cwd || agent.cwd,
        ) &&
        leavesDir(
          toolInput,
          agent.cwd,
          input.cwd || agent.cwd,
          undefined,
          this.leavesExemptDir,
        )
      )
        return deny(OUTSIDE_MESSAGE);
      if (looseHelper && !UNASKED_HELPER_TOOLS.has(input.tool_name))
        return this.leadDecides(agent, input.agent_id!, mode!);
      return {};
    };
  }

  // Bring a running session in line with the mode the layers give it now.
  // repick: the user picked this agent's mode themselves (setAgentMode).
  private applyMode(id: string, repick = false): void {
    const agent = this.agents.get(id);
    if (!agent) return;
    const { mode, source } = this.modeOf(id);
    const before = agent.view.mode;
    agent.view.mode = mode;
    agent.view.modeSource = source;
    agent.view.defaultMode = this.defaultModeOf(agent.view.project).mode;
    this.changed();
    if (!this.isAgentRunning(agent)) {
      agent.allowedRank = sdkRank(SDK_MODE[mode]);
      return;
    }
    // Nothing to switch (and a switch still in flight keeps its allowance),
    // unless Claude Code dropped the session to a stricter mode by itself:
    // the user picking their mode again sends it again. Only their own
    // pick for this agent (a change to the global mode is not one), and
    // never Bypass: that is sent only on its own confirmed click, which
    // changes the mode.
    if (mode === before && (!repick || !agent.droppedTo || mode === 'bypass'))
      return;
    const target = SDK_MODE[mode];
    // While the switch is in flight the session may still report the old
    // mode, so allow the looser of the two until it is done.
    agent.allowedRank = Math.max(agent.allowedRank, sdkRank(target));
    this.log(agent, `Mode: ${MODE_LABEL[mode]}`);
    const seq = ++agent.modeSeq;
    agent.session.setPermissionMode(target).then(
      () => {
        agent.confirmedMode = mode;
        if (agent.view.mode === mode) agent.allowedRank = sdkRank(target);
        // Every switch that went through counts, even one a newer switch
        // has overtaken: the session was in that mode, and the agent may
        // have asked in it.
        if (isLooser(agent.strictestSince, mode)) agent.strictestSince = mode;
        // Only the latest switch's answer says which mode the session is in.
        if (seq !== agent.modeSeq || agent.view.mode !== mode) return;
        agent.droppedTo = undefined;
        const was = agent.strictestSince;
        agent.strictestSince = mode;
        // Looser now: the requests waiting are retried. Only once the switch
        // is done, never at the click: a retry before it would meet the old
        // mode and just ask again.
        if (
          isLooser(mode, was) &&
          this.agents.get(id) === agent &&
          this.isAgentRunning(agent)
        )
          this.retryWaiting(agent, mode);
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
          this.overrides.set(agent.view.id, before);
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
  // only for the current instance of this agent id, and not while quitting.
  // `answer`: the agent's whole answer, for the one the user is talking to.
  private finished(agent: Agent, outcome: Outcome, answer?: string): void {
    if (this.closing || this.agents.get(agent.view.id) !== agent) return;
    this.emit('finished', agent.view.id, outcome, answer);
  }

  // After a turn: how full its context is now, and the plan's limits (at
  // most once a minute, across every session).
  private async measure(agent: Agent, session: QuerySession): Promise<void> {
    // A local model has no plan limits to report.
    if (!agent.local) void this.limits?.refresh(session);
    const percent = await contextPercent(session);
    if (percent === undefined || agent.session !== session) return;
    if (agent.view.contextPercent === percent) return;
    agent.view.contextPercent = percent;
    this.changed();
  }

  private async consume(agent: Agent, session: QuerySession): Promise<void> {
    try {
      for await (const message of session) {
        // A stopped agent stays stopped: a message already on its way must
        // not mark it working again and keep a slot under the agent limit.
        // A session replaced by a new one (its resume failed) is done.
        if (agent.retired || agent.session !== session) break;
        this.handle(agent, message, session);
        if (message.type === 'result') void this.measure(agent, session);
        else if (message.type === 'rate_limit_event' && !agent.local)
          void this.limits?.refresh(session, true);
      }
      if (agent.session !== session || this.resumeFailed(agent, session))
        return;
      if (agent.view.status !== 'error') agent.view.status = 'stopped';
    } catch (err) {
      if (agent.session !== session || this.resumeFailed(agent, session))
        return;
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
    this.endHelpers(agent);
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

  // Claude Code can also put a session in a stricter mode by itself: it
  // turns Auto off when the model is switched to one that can't run it.
  // The card would still say Auto while every call asks, so say so in its
  // activity, once. Not while a switch is in flight: the session may still
  // report the mode it is leaving.
  private noteStricter(agent: Agent, reported: PermissionMode): void {
    const { mode } = agent.view;
    // Plan mode is the agent planning, and it returns to the mode before.
    if (agent.confirmedMode !== mode || reported === 'plan') return;
    if (sdkRank(reported) >= sdkRank(SDK_MODE[mode])) {
      agent.droppedTo = undefined;
      return;
    }
    if (agent.droppedTo === reported) return;
    this.markDropped(agent, reported);
    const model = agent.view.activeModel ?? agent.view.model;
    // Bypass is never sent again by itself (applyMode), so a new start is
    // the way back to it.
    // On a model listed without Auto, picking Auto again can't help.
    const back =
      mode === 'bypass'
        ? 'Start it again to use Bypass.'
        : mode === 'auto' && this.runsAuto(agent.view.model) === false
          ? 'Pick another model to turn it back on.'
          : `Pick ${MODE_LABEL[mode]} again to turn it back on.`;
    this.log(
      agent,
      `${MODE_LABEL[mode]} is off: the session switched to ${sdkLabel(reported)}${model ? ` (${model} may not run ${MODE_LABEL[mode]})` : ''}. ${back}`,
    );
  }

  // Note that the session is in a stricter mode than its card's. Its
  // waiting requests may have been asked in that mode: once the user's
  // mode is back, they are retried (applyMode, reapplyAuto).
  private markDropped(agent: Agent, reported: PermissionMode): void {
    agent.droppedTo = reported;
    const dropped =
      MODES.find((m) => sdkRank(SDK_MODE[m]) === sdkRank(reported)) ?? 'manual';
    if (isLooser(agent.strictestSince, dropped)) agent.strictestSince = dropped;
  }

  // Switching the model can turn Auto off. Send the user's own Auto again
  // right after: it restores their choice and grants nothing new. Only
  // when the card is in Auto with no switch in flight, checked right before
  // sending, so a later click (Manual) is sent after it and wins. Not
  // while the agent is in Plan mode: that waits on its plan, and returns
  // to Auto by itself. Nor on a model known not to run Auto: it would only
  // fail (setAgentModel said so). If it fails, say so; the card keeps the
  // user's choice.
  private async reapplyAuto(agent: Agent): Promise<void> {
    if (
      this.agents.get(agent.view.id) !== agent ||
      !this.isAgentRunning(agent) ||
      agent.view.mode !== 'auto' ||
      agent.confirmedMode !== 'auto' ||
      agent.reportedMode === 'plan' ||
      agent.local ||
      this.runsAuto(agent.view.model) === false
    )
      return;
    try {
      await agent.session.setPermissionMode(SDK_MODE.auto);
      if (agent.view.mode !== 'auto' || agent.confirmedMode !== 'auto') return;
      agent.droppedTo = undefined;
      if (isLooser('auto', agent.strictestSince)) {
        agent.strictestSince = 'auto';
        this.retryWaiting(agent, 'auto');
      }
    } catch (err) {
      // Gone, or the user picked another mode meanwhile: nothing to say.
      if (
        this.agents.get(agent.view.id) !== agent ||
        !this.isAgentRunning(agent) ||
        agent.view.mode !== 'auto'
      )
        return;
      // Treated as off, like a report of Manual: picking Auto sends it
      // again, and Auto coming back retries the requests waiting.
      this.markDropped(agent, 'default');
      this.log(
        agent,
        `Auto may be off: it could not be turned back on after the model switch (${err instanceof Error ? err.message : String(err)}). Pick Auto again to try again.`,
      );
    }
  }

  private fail(agent: Agent, err: unknown): void {
    agent.view.status = 'error';
    agent.view.error = truncate(
      err instanceof Error ? err.message : String(err),
    );
    this.log(agent, `Error: ${agent.view.error}`, 'error');
  }

  private handle(agent: Agent, message: SDKMessage, session: unknown): void {
    const view = agent.view;
    if (message.type === 'system' && message.subtype === 'init') {
      if (typeof message.session_id === 'string')
        agent.sessionId = message.session_id;
      if (typeof message.model === 'string' && message.model)
        view.activeModel = message.model;
      // It has begun: a chat's lead keeps this session as its conversation
      // (a resumed one may report a new id).
      agent.begun = true;
      agent.early = [];
      if (agent.history && isSessionId(message.session_id)) {
        agent.conversation = message.session_id;
        this.keep(agent);
      }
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
      if (message.permissionMode) agent.reportedMode = message.permissionMode;
      if (
        message.permissionMode &&
        this.tooLoose(agent, message.permissionMode)
      )
        return;
      if (message.permissionMode)
        this.noteStricter(agent, message.permissionMode);
      view.status = 'working';
      this.changed();
    } else if (
      message.type === 'system' &&
      message.subtype === 'status' &&
      message.permissionMode
    ) {
      agent.reportedMode = message.permissionMode;
      if (!this.tooLoose(agent, message.permissionMode))
        this.noteStricter(agent, message.permissionMode);
    } else if (
      message.type === 'assistant' &&
      message.parent_tool_use_id === null
    ) {
      view.status = 'working';
      for (const block of message.message.content) {
        if (block.type === 'text' && block.text.trim())
          this.log(agent, block.text.trim(), 'agent');
        if (block.type === 'tool_use')
          this.log(agent, describeTool(block.name, block.input), 'tool');
      }
    } else if (
      message.type === 'system' &&
      (message.subtype === 'task_started' ||
        message.subtype === 'task_progress' ||
        message.subtype === 'task_notification')
    ) {
      this.helperEvent(agent, message);
    } else if (
      message.type === 'system' &&
      message.subtype === 'permission_denied'
    ) {
      // Denials we made ourselves are already logged by canUseTool.
      if (!agent.deniedTools.delete(message.tool_name)) {
        this.log(agent, `Blocked: ${message.tool_name}`, 'tool');
      }
    } else if (
      message.type === 'system' &&
      message.subtype === 'commands_changed'
    ) {
      // The whole list again (a skill found as it works): it replaces ours.
      agent.commands = message.commands;
      this.changed();
    } else if (
      message.type === 'system' &&
      message.subtype === 'background_tasks_changed'
    ) {
      // The whole set of live background tasks: it replaces ours. Ambient
      // ones are housekeeping, not the agent's work.
      agent.backgroundTasks = message.tasks.filter((t) => !t.ambient).length;
    } else if (
      message.type === 'system' &&
      message.subtype === 'compact_boundary'
    ) {
      // /compact, or Claude Code's own when the conversation got long.
      this.log(
        agent,
        message.compact_metadata.trigger === 'auto'
          ? 'Compacted the conversation (it was getting long).'
          : 'Compacted the conversation.',
      );
    } else if (message.type === 'conversation_reset') {
      // /clear: its context starts over (the chat pane keeps the lines).
      this.log(agent, 'Cleared the conversation.');
    } else if (message.type === 'result') {
      const ok = message.subtype === 'success' && !message.is_error;
      // A resume that failed may say so in a result before it begins.
      if (!ok && this.resumeFailed(agent, session)) return;
      agent.deniedTools.clear();
      const command = agent.commandTurn;
      agent.commandTurn = undefined;
      if (command?.local) return this.commandDone(agent, message, command);
      if (ok) {
        view.status = 'idle';
        agent.idleSince = Date.now();
        view.lastResult = truncate(message.result);
        // The result usually repeats the agent's last message; show it once.
        const last = view.activity.at(-1);
        if (last && last.text === visible(keepLines(message.result)))
          view.activity.pop();
        this.log(agent, `Finished: ${message.result}`, 'result');
        this.finished(agent, 'done', message.result);
      } else {
        view.status = 'error';
        view.error = truncate(
          message.subtype === 'success'
            ? message.result
            : `Stopped early (${message.subtype})`,
        );
        this.log(agent, `Error: ${view.error}`, 'error');
        this.finished(agent, 'error');
      }
    }
  }

  // A command Claude Code answered itself (/compact, /context) is done. It
  // isn't the agent's work: its output already shows as the agent's line
  // (or a note), the card keeps its last result, and nothing is reported up
  // or read out. The session goes on, even after a failed one.
  private commandDone(
    agent: Agent,
    message: SDKResultMessage,
    command: { followed?: boolean },
  ): void {
    // A message sent after the command keeps it working, until that
    // message's own result.
    if (!command.followed) {
      agent.view.status = 'idle';
      agent.idleSince = Date.now();
    }
    if (message.subtype === 'success' && !message.is_error) this.changed();
    else
      this.log(
        agent,
        `Error: ${message.subtype === 'success' ? message.result : `the command stopped (${message.subtype})`}`,
        'error',
      );
  }

  // A helper (Claude Code sub agent) the lead started, working or ending.
  // Shell commands and other background tasks aren't helpers.
  private helperEvent(
    agent: Agent,
    message: Extract<
      SDKMessage,
      { subtype: 'task_started' | 'task_progress' | 'task_notification' }
    >,
  ): void {
    const helpers = (agent.view.helpers ??= []);
    const known = helpers.find((h) => h.id === message.task_id);
    if (message.subtype === 'task_started') {
      const isAgent =
        message.task_type === 'local_agent' || Boolean(message.subagent_type);
      if (!isAgent || message.ambient || message.skip_transcript || known)
        return;
      helpers.push({
        id: message.task_id,
        description: truncate(message.description || 'A helper', 120),
        ...(message.subagent_type ? { type: message.subagent_type } : {}),
        status: 'working',
        startedAt: Date.now(),
      });
      // Keep the working ones, and the latest that ended.
      while (helpers.length > MAX_HELPERS) {
        const old = helpers.findIndex((h) => h.status !== 'working');
        if (old < 0) break;
        helpers.splice(old, 1);
      }
      this.log(agent, `Helper started: ${message.description}`, 'note');
      return;
    }
    if (!known) return;
    if (message.subtype === 'task_progress') {
      if (message.last_tool_name) known.lastTool = message.last_tool_name;
      if (message.summary) known.summary = truncate(message.summary, 160);
      this.changed();
      return;
    }
    known.status =
      message.status === 'completed'
        ? 'done'
        : message.status === 'failed'
          ? 'failed'
          : 'stopped';
    known.endedAt = Date.now();
    known.lastTool = undefined;
    if (message.summary) known.summary = truncate(message.summary, 160);
    this.log(
      agent,
      `Helper ${known.status === 'done' ? 'finished' : known.status}: ${known.description}`,
      'note',
    );
  }

  private log(agent: Agent, text: string, kind: ActivityKind = 'note'): void {
    agent.view.activity.push({
      time: Date.now(),
      text: visible(
        kind === 'agent' || kind === 'result'
          ? keepLines(text)
          : truncate(text),
      ),
      kind,
    });
    if (agent.view.activity.length > MAX_ACTIVITY) agent.view.activity.shift();
    this.keep(agent);
    this.changed();
  }

  private changed(): void {
    this.emit('change');
  }
}

// What a chat's lead keeps: its thread as the chat pane shows it, and its
// conversation's session.
// A kept conversation, picked up only on the model it ran on: one from
// Claude is never sent to the local model, nor the other way (switching
// between Claude and Local starts chats fresh, their threads still shown).
function onSameModel(
  kept: KeptThread | undefined,
  local: LocalModel | undefined,
): KeptThread | undefined {
  if (!kept?.sessionId || kept.local === local?.model) return kept;
  const { sessionId: _, ...rest } = kept;
  return rest;
}

// A local model never runs in Auto (LOCAL_NO_AUTO): Manual instead.
function noAutoLocally<T extends { mode: Mode }>(picked: T): T {
  return picked.mode === 'auto' ? { ...picked, mode: 'manual' } : picked;
}

function keptOf(agent: Agent): KeptThread {
  return {
    ...(agent.conversation ? { sessionId: agent.conversation } : {}),
    ...(agent.local ? { local: agent.local.model } : {}),
    name: agent.view.name,
    ...(agent.view.task ? { title: agent.view.task } : {}),
    activity: [...agent.view.activity],
  };
}

const WAITING = 'Waiting for approval: ';
// After the call on that line: why Claude Code asked (askReason).
const WHY = ' (why: ';

// The waiting line for a call, with why it was asked in the room left: the
// line must never be cut (log), or it loses the closing ')' settleWaiting
// looks for. Too little room: the reason stays on the card only.
const MIN_REASON = 12;
export function waitingLine(detail: string, reason?: string): string {
  const line = `${WAITING}${detail}`;
  const room = MAX_TEXT - line.length - WHY.length - 1;
  if (!reason || room < MIN_REASON) return line;
  return `${line}${WHY}${truncate(reason, room)})`;
}

// Approvals never outlast a session. In a kept thread, a request that was
// still waiting becomes a plain note (the thread hides the waiting line,
// as it shows the live request with its buttons instead); one answered
// later is left to its answer ("Allowed: …").
export function settleWaiting(activity: ActivityEntry[]): ActivityEntry[] {
  const answered = new Map<string, number>();
  const kept: ActivityEntry[] = [];
  for (const entry of [...activity].reverse()) {
    const answer = /^(?:Allowed|Denied): (.*)$/s.exec(entry.text);
    if (answer && entry.kind === 'note')
      answered.set(answer[1], (answered.get(answer[1]) ?? 0) + 1);
    // Only the app's own notes: an agent's words that read like one stay
    // the agent's.
    if (entry.kind !== 'note' || !entry.text.startsWith(WAITING)) {
      kept.push(entry);
      continue;
    }
    const rest = entry.text.slice(WAITING.length);
    // Its answer names the call without why it was asked. The whole line
    // first: a call can itself end in "(why: …)".
    const cut =
      !answered.get(rest) && rest.endsWith(')') ? rest.lastIndexOf(WHY) : -1;
    const detail = cut >= 0 ? rest.slice(0, cut) : rest;
    const times = answered.get(detail) ?? 0;
    if (times > 0) answered.set(detail, times - 1);
    else
      kept.push({
        ...entry,
        kind: 'note',
        text: `Was waiting for approval: ${rest}`,
      });
  }
  return kept.reverse();
}

// What makes a local agent lean: only the tools that matter (the rest cost
// tokens a small model has to read before the user speaks), and no Claude
// Code settings sources (no skills, no CLAUDE.md) unless Settings adds them
// back. Without `settingSources` Claude Code reads them all, as on Claude.
export function localAgentOptions(
  extras: LocalExtras,
): Pick<Options, 'tools' | 'settingSources'> {
  return {
    tools: [
      'Bash',
      'Read',
      'Edit',
      'Write',
      'Glob',
      'Grep',
      ...(extras.web ? ['WebFetch'] : []),
      ...(extras.helpers ? ['Agent'] : []),
      ...(extras.skills ? ['Skill'] : []),
    ],
    ...(extras.skills || extras.claudeMd ? {} : { settingSources: [] }),
  };
}

// What every agent is told about its place: the one lead (mini boss) of its
// project or chat. The main orchestrator hands it the user's work and reads
// its report to the user; it hands parts to its own helpers (Claude Code's
// sub agents), whose full results come back to it.
// Without the Agent tool (a local agent without Helpers) it says nothing
// of helpers.
export function leadBrief(project: string, helpers = true): string {
  const helpersLine = helpers
    ? `
- For work that splits into independent parts, or needs a fresh context, hand those parts to helpers with the Agent tool. They work in this same folder, and their full results come back to you. Do small or tightly linked work yourself.`
    : '';
  return `You are the lead agent for "${project}" in ClaudeGentic, a voice app. The user talks to a main orchestrator, which hands work to one lead per project or chat: you. Messages come from the user directly, or from the orchestrator on their behalf.${helpersLine}
- When you finish a piece of work (not a quick answer), end your reply with a short report in plain words:
  Findings: what you found or did, the important parts only.
  Decisions needed: numbered questions only the user can answer, or "none".
  Next steps: what you'd do next.
  The orchestrator reads this report to the user, who may not be looking at the screen.`;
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

// Claude Code's reason for asking, short and shown as text only. It can
// quote the command, so a --token value is hidden. Not the app's own
// LEAD_DECIDES note, which isn't Claude Code's.
const MAX_REASON = 160;
export function askReason(reason: unknown): string | undefined {
  if (typeof reason !== 'string' || reason === LEAD_DECIDES) return undefined;
  const short = truncate(
    visible(reason.replace(/(--token[=\s]+)\S+/gi, '$1…')),
    MAX_REASON,
  );
  return short || undefined;
}

// The short card's two lines (see "The short approval card" in
// permissions.ts): what it is and what it's for, then what it may touch.
// The action stays the only thing spoken.
export function shortApproval(
  toolName: string,
  input: Record<string, unknown>,
  cwd: string,
  labels: Record<string, string> = {},
): Pick<ApprovalView, 'kind' | 'purpose' | 'effects'> {
  const purpose = approvalPurpose(toolName, input);
  const effects = approvalEffects(toolName, input, cwd, labels);
  return {
    kind: approvalKind(toolName, labels),
    ...(purpose ? { purpose } : {}),
    ...(effects.length ? { effects } : {}),
  };
}

function truncate(text: string, max = MAX_TEXT): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

// Like truncate, but keeps line breaks (at most one blank line in a row).
function keepLines(text: string, max = MAX_ANSWER): string {
  const clean = text
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}
