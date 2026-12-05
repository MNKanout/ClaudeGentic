// The orchestrator's tools. The handlers are plain functions (easy to test);
// buildToolServer() wraps them as an in-process MCP server for the SDK.
import { z } from 'zod';
import {
  EFFORT_LABEL,
  fallbackModels,
  findModelOption,
  modelDisplayName,
} from '../shared/models';
import {
  type AgentView,
  EFFORT_LEVELS,
  type EffortLevel,
  type ModelOption,
  type ProjectInfo,
} from '../shared/types';
import type { AgentManager } from './agentManager';
import { MODE_LABEL } from './permissions';
import { findProject, projectFolder } from './projects';
import type { Sdk } from './sdk';

export const TOOL_SERVER = 'orchestrator';
export const TOOL_NAMES = [
  'list_projects',
  'start_agent',
  'start_chat',
  'send_to_agent',
  'stop_agent',
  'get_status',
];

// The orchestrator's tools. restartAgent is for the app only.
export type ToolHandlers = Omit<
  ReturnType<typeof createToolHandlers>,
  'restartAgent'
>;

// projects: the projects the user added, read on every call so an added or
// removed project applies at once. Agents only ever work inside one of them.
// onlyProjects: automated tests limit the orchestrator to these projects, so
// a misheard project name can never start an agent in a real project.
// models: the models Claude offers, for start_agent's model and effort.
export function createToolHandlers(
  manager: AgentManager,
  projects: () => ProjectInfo[],
  onlyProjects?: string[],
  models: () => ModelOption[] = fallbackModels,
  // The chat for an allowed plugin (by name), or a new one without a
  // plugin, made by the app (chats.ts). Throws if the plugin isn't allowed.
  openChat?: (plugin?: string) => ProjectInfo,
  // False while the orchestrator answers a lead's report rather than the
  // user: then nothing may be started or messaged.
  canAct: () => boolean = () => true,
) {
  // Starting or messaging agents is only ever on the user's request. A
  // report is a lead's text, which could say anything: answering it, the
  // orchestrator may tell the user, never act.
  function mayAct(): void {
    if (!canAct())
      throw new Error(
        "This turn answers a mini boss's report, not the user: agents are only started or messaged when the user asks. Tell the user what came in and ask what they decide.",
      );
  }
  function listProjects(): ProjectInfo[] {
    // Automated tests keep to their own projects, but may use chats (the
    // app makes their folders).
    return projects().filter(
      (p) =>
        !p.missing &&
        (p.chat || !onlyProjects || onlyProjects.includes(p.name)),
    );
  }

  // Match a project name from the model against the added projects,
  // case-insensitively, and check its folder again before an agent runs
  // there.
  async function resolveProject(
    name: string,
  ): Promise<{ project: string; cwd: string }> {
    const known = listProjects();
    const project = findProject(known, name);
    if (!project) {
      throw new Error(
        known.length
          ? `No project named "${name}". Known projects: ${known.map((p) => p.name).join(', ')}. To work in another folder, the user adds it as a project in the sidebar.`
          : 'No projects yet. The user adds project folders in the sidebar ("Add project").',
      );
    }
    return { project: project.name, cwd: projectFolder(project) };
  }

  // The model the orchestrator asked for, by id or name ("opus", "Opus"),
  // among the ones Claude offers. An unknown one is an error that lists them.
  function resolveModel(name: string | undefined): string | undefined {
    const wanted = name?.trim();
    if (!wanted) return undefined;
    const list = models();
    const found =
      list.find(
        (m) =>
          m.id.toLowerCase() === wanted.toLowerCase() ||
          m.name.toLowerCase() === wanted.toLowerCase(),
      ) ?? findModelOption(list, wanted);
    if (!found)
      throw new Error(
        `No model "${wanted}". Models: ${list.map((m) => `${m.name} (${m.id})`).join(', ')}.`,
      );
    return found.id;
  }

  // The agent the orchestrator means by an id ("billing#2") or a made-up
  // name ("Whirly"), case-insensitively.
  function agentNamed(text: string): AgentView | undefined {
    const wanted = text.trim().toLowerCase();
    return manager
      .list()
      .find(
        (a) => a.id.toLowerCase() === wanted || a.name.toLowerCase() === wanted,
      );
  }
  const isName = (agent: AgentView, text: string) =>
    agent.name.toLowerCase() === text.trim().toLowerCase();

  // What an agent runs on, as the reply says it: "Opus, high effort".
  function runsOn(view: AgentView | undefined): string {
    if (view?.local) return `the local model ${view.local}`;
    if (!view?.model) return "the user's default model";
    const name = modelDisplayName(models(), view.model);
    return view.effort
      ? `${name}, ${EFFORT_LABEL[view.effort].toLowerCase()} effort`
      : name;
  }

  // The project's (or chat's) lead gets the task: started if it isn't
  // running. Returns as soon as the task is queued; the lead works in the
  // background.
  async function startAgent(args: {
    project: string;
    task: string;
    title?: string;
    model?: string;
    effort?: EffortLevel;
  }): Promise<string> {
    const { project, cwd } = await resolveProject(args.project);
    const model = resolveModel(args.model);
    const { outcome, id } = manager.start(project, cwd, args.task, {
      title: args.title,
      ...(model ? { model } : {}),
      ...(args.effort ? { effort: args.effort } : {}),
    });
    if (outcome === 'sent') {
      const kept =
        model || args.effort
          ? ` It keeps running on ${runsOn(manager.get(id))}: a mini boss keeps its model while it runs.`
          : '';
      return `${project}'s mini boss, ${manager.get(id)?.name ?? id}, was already running; sent it the task as a follow-up.${kept}`;
    }
    const view = manager.get(id);
    // A project on a local model runs every agent on it, with no effort.
    // A model with fixed effort, or without that level, runs without it.
    const noEffort =
      view?.local && (model || args.effort)
        ? ` ${project} runs on a local model, so the model and effort asked for don't apply.`
        : args.effort && view?.effort !== args.effort
          ? ` ${EFFORT_LABEL[args.effort]} effort isn't available for that model, so it uses the model's own.`
          : '';
    const name = view?.name ?? id;
    return `Started ${project}'s mini boss, ${name}, in ${project} (${cwd}) on ${runsOn(view)}.${noEffort} It works in the background, hands parts to its own helpers, and can only reach files in that folder. Its report comes to you when it finishes.`;
  }

  return {
    // Not an orchestrator tool: Start again on a stopped card. The folder is
    // resolved among the current projects (the project may have been removed
    // since the agent ran), so an agent is never started outside one.
    async restartAgent(id: string): Promise<void> {
      const view = manager.get(id);
      if (!view) throw new Error(`No agent for ${id}.`);
      const { cwd } = await resolveProject(view.project);
      manager.restart(id, cwd);
    },

    async listProjects(): Promise<string> {
      const known = listProjects();
      const folders = known.filter((p) => !p.chat);
      const chats = known.filter((p) => p.chat);
      const lines = [
        folders.length
          ? `Projects (each agent can only reach its own project's folder): ${folders.map((p) => `${p.name} (${p.path})`).join(', ')}.\nFor a task across several projects, start one agent per project, within the agent limit.`
          : 'No projects yet. The user adds project folders in the sidebar ("Add project").',
      ];
      if (chats.length)
        lines.push(
          `Chats (not tied to a project; each has a folder the app made, and start_agent takes their names too): ${chats.map((p) => p.name).join(', ')}.`,
        );
      return lines.join('\n');
    },

    async startAgent(args: Parameters<typeof startAgent>[0]) {
      mayAct();
      return startAgent(args);
    },

    // A chat (not a project): for a plugin the user allowed, or without
    // one. The app makes its folder, or uses the plugin's chat from before.
    async startChat(args: {
      plugin?: string;
      task: string;
      title?: string;
      model?: string;
      effort?: EffortLevel;
    }): Promise<string> {
      mayAct();
      if (!openChat) throw new Error('Chats are not available.');
      const chat = openChat(args.plugin);
      const started = await startAgent({ ...args, project: chat.name });
      return `${started} This is a chat (${chat.name}), not a project.`;
    },

    async sendToAgent(args: {
      project: string;
      message: string;
    }): Promise<string> {
      mayAct();
      const byId = agentNamed(args.project);
      if (byId && byId.status !== 'stopped' && byId.status !== 'error') {
        manager.send(byId.id, args.message);
        return `Sent to ${byId.name} (${byId.id}).`;
      }
      const { project } = await resolveProject(args.project);
      const running = manager
        .list()
        .filter(
          (a) =>
            a.project === project &&
            a.status !== 'stopped' &&
            a.status !== 'error',
        );
      if (running.length === 0) {
        return `No agent is running in ${project}. Use start_agent to start one.`;
      }
      if (running.length > 1) {
        return `Multiple agents are running in ${project} (${running.map((a) => `${a.name}: ${a.id}`).join(', ')}). Specify the agent by name or ID.`;
      }
      manager.send(running[0].id, args.message);
      return `Sent to ${running[0].name} (${running[0].id}).`;
    },

    // Stop a running agent, named the same ways sendToAgent takes: a
    // subagent id or made-up name first, else the project's one running
    // agent. Its work is kept; the user can start it again from its card.
    async stopAgent(args: { project: string }): Promise<string> {
      mayAct();
      const reason = "Stopped on the user's request.";
      const byId = agentNamed(args.project);
      if (byId && byId.status !== 'stopped' && byId.status !== 'error') {
        // A made-up name that is also a project's name could mean either:
        // sending a message there would misdeliver, but stopping would
        // destroy a session, so never guess.
        const wanted = args.project.trim().toLowerCase();
        const alsoProject =
          byId.id.toLowerCase() !== wanted &&
          listProjects().some((p) => p.name.toLowerCase() === wanted);
        if (alsoProject)
          return `"${args.project}" names both the agent ${byId.name} (${byId.id}) and a project. Use an agent ID (such as "${byId.id}") to say which to stop.`;
        manager.stopAgent(byId.id, reason);
        return `Stopped ${byId.name} (${byId.id}).`;
      }
      const { project } = await resolveProject(args.project);
      const running = manager
        .list()
        .filter(
          (a) =>
            a.project === project &&
            a.status !== 'stopped' &&
            a.status !== 'error',
        );
      if (running.length === 0) {
        return `No agent is running in ${project}.`;
      }
      if (running.length > 1) {
        return `Multiple agents are running in ${project} (${running.map((a) => `${a.name}: ${a.id}`).join(', ')}). Specify the agent by name or ID.`;
      }
      manager.stopAgent(running[0].id, reason);
      return `Stopped ${running[0].name} (${running[0].id}).`;
    },

    async getStatus(args: { project?: string }): Promise<string> {
      if (args.project) {
        const byId = agentNamed(args.project);
        if (byId && (byId.id !== byId.project || isName(byId, args.project)))
          return summarize(byId);
        const { project } = await resolveProject(args.project);
        const matches = manager.list().filter((a) => a.project === project);
        return matches.length
          ? matches.map(summarize).join('\n\n')
          : `No agent has run in ${project} since the app started.`;
      }
      const views = manager.list();
      return views.length
        ? views.map(summarize).join('\n\n')
        : 'No agents have been started since the app started.';
    },
  };
}

// One agent in the context that goes with every orchestrator turn. No count
// of waiting requests: in every turn, it would keep the model bringing them
// up again and again. get_status says what waits when the user asks.
export function contextLine(view: AgentView): string {
  const taskPart = view.task ? `, "${view.task}"` : '';
  return `${view.name} = ${view.id} (${view.status}${taskPart})`;
}

// Short status text for the model: kept small because it costs context and usage.
export function summarize(view: AgentView): string {
  const label =
    view.id !== view.project
      ? `${view.name}: ${view.id} (${view.project})`
      : `${view.name}: ${view.project}`;
  const lines = [
    `${label}: ${view.status}, started ${clock(view.startedAt)}, mode ${MODE_LABEL[view.mode]}.`,
  ];
  if (view.task) lines.push(`Task: ${view.task}`);
  if (view.approvals.length)
    lines.push(
      `Waiting for the user to approve: ${view.approvals.map((a) => a.action).join('; ')}.`,
    );
  if (view.error) lines.push(`Error: ${view.error}`);
  if (view.lastResult) lines.push(`Last result: ${view.lastResult}`);
  // Each kept short: an agent's answer can be long.
  const recent = view.activity
    .slice(-5)
    .map((entry) => `- ${clock(entry.time)} ${short(entry.text)}`);
  if (recent.length) lines.push('Recent activity:', ...recent);
  return lines.join('\n');
}

function short(text: string, max = 300): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

function clock(time: number): string {
  return new Date(time).toLocaleTimeString([], {
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function buildToolServer(sdk: Sdk, handlers: ToolHandlers) {
  const run = async (work: () => Promise<string>) => {
    try {
      return { content: [{ type: 'text' as const, text: await work() }] };
    } catch (err) {
      const text = err instanceof Error ? err.message : String(err);
      return { content: [{ type: 'text' as const, text }], isError: true };
    }
  };

  return sdk.createSdkMcpServer({
    name: TOOL_SERVER,
    tools: [
      sdk.tool(
        'list_projects',
        'List the project folders agents can work in.',
        {},
        () => run(() => handlers.listProjects()),
      ),
      sdk.tool(
        'start_agent',
        "Give a task to a project's lead agent (its mini boss), starting it if it isn't running. A project or chat has one lead; it hands parts of the work to its own helpers. Returns immediately; the lead works in the background, can only reach its own folder, and its report comes back to you when it finishes. Only a few leads can run at once: for a task across several projects, use one lead per project, within the limit.",
        {
          project: z
            .string()
            .describe('Project name, exactly as list_projects returns it'),
          task: z
            .string()
            .describe('What the agent should do, in clear instructions'),
          title: z
            .string()
            .min(1)
            .optional()
            .describe('Optional short 3-6 word task label for the UI card'),
          model: z
            .string()
            .optional()
            .describe(
              "Only when the user asks for a model: its name, such as opus, sonnet or haiku. Omit to use the user's default agent model.",
            ),
          effort: z
            .enum(EFFORT_LEVELS)
            .optional()
            .describe(
              'Only when the user asks for a thinking effort: low, medium, high, xhigh (extra high) or max. Omit to use the default. Not every model has every level.',
            ),
        },
        (args) => run(() => handlers.startAgent(args)),
      ),
      sdk.tool(
        'start_chat',
        "Start an agent in a chat: not tied to a project, for a plugin the user turned on for agents (such as JobAgento), or for anything else when no plugin is named. A plugin has one chat, made the first time and used again after; without a plugin, each call makes a new chat. Like start_agent, it returns immediately and the agent can only reach its chat's own folder.",
        {
          plugin: z
            .string()
            .optional()
            .describe(
              'The plugin the chat is for, by name (such as "JobAgento"). Omit for a chat without a plugin.',
            ),
          task: z
            .string()
            .describe('What the agent should do, in clear instructions'),
          title: z
            .string()
            .min(1)
            .optional()
            .describe('Optional short 3-6 word task label for the UI card'),
          model: z
            .string()
            .optional()
            .describe(
              "Only when the user asks for a model: its name, such as opus, sonnet or haiku. Omit to use the user's default agent model.",
            ),
          effort: z
            .enum(EFFORT_LEVELS)
            .optional()
            .describe(
              'Only when the user asks for a thinking effort: low, medium, high, xhigh (extra high) or max. Omit to use the default.',
            ),
        },
        (args) => run(() => handlers.startChat(args)),
      ),
      sdk.tool(
        'send_to_agent',
        'Send a follow-up message to a running agent by project folder name or subagent ID (such as "billing#2").',
        {
          project: z
            .string()
            .describe(
              'Project folder name, subagent ID (e.g. "billing#2") or the agent\'s name (e.g. "Whirly")',
            ),
          message: z.string().describe('The follow-up message'),
        },
        (args) => run(() => handlers.sendToAgent(args)),
      ),
      sdk.tool(
        'stop_agent',
        'Stop a running agent by project folder name, subagent ID (such as "billing#2") or the agent\'s name. Only when the user asks for it. The agent\'s work so far is kept, and the user can start it again from its card.',
        {
          project: z
            .string()
            .describe(
              'Project folder name, subagent ID (e.g. "billing#2") or the agent\'s name (e.g. "Whirly")',
            ),
        },
        (args) => run(() => handlers.stopAgent(args)),
      ),
      sdk.tool(
        'get_status',
        'Get the status and recent activity of one project or subagent, or of all agents when project is omitted.',
        {
          project: z
            .string()
            .optional()
            .describe(
              "Project folder name, subagent ID or the agent's name; omit for all agents",
            ),
        },
        (args) => run(() => handlers.getStatus(args)),
      ),
    ],
  });
}
