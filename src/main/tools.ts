// The orchestrator's tools. The handlers are plain functions (easy to test);
// buildToolServer() wraps them as an in-process MCP server for the SDK.
import { readdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import type { AgentView } from '../shared/types';
import type { AgentManager } from './agentManager';
import { MODE_LABEL, checkWorkspace } from './permissions';
import type { Sdk } from './sdk';

export const TOOL_SERVER = 'orchestrator';
export const TOOL_NAMES = [
  'list_projects',
  'start_agent',
  'send_to_agent',
  'get_status',
];

// The four orchestrator tools. restartAgent is for the app only.
export type ToolHandlers = Omit<
  ReturnType<typeof createToolHandlers>,
  'restartAgent'
>;

// The project name that means the whole workspace, for a task across every
// project in it.
export const WHOLE_WORKSPACE = '.';

// workspace: the folder set in Settings, read on every call so a change
// applies at once. Its subfolders are the projects, and an agent can also
// work in the whole workspace.
// onlyProjects: automated tests limit the orchestrator to these folders, so
// a misheard project name can never start an agent in a real project (or in
// the whole workspace).
export function createToolHandlers(
  manager: AgentManager,
  workspace: () => string,
  onlyProjects?: string[],
) {
  // The workspace, if it may be one: a config file edited by hand could name
  // the home folder itself, which would put everything in reach.
  function root(): string {
    const dir = workspace();
    const problem = checkWorkspace(dir);
    if (problem)
      throw new Error(
        `The workspace ${dir} can't be used: ${problem} Pick another folder in Settings.`,
      );
    return dir;
  }

  async function listProjects(): Promise<string[]> {
    const entries = await readdir(root(), { withFileTypes: true });
    return entries
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
      .map((entry) => entry.name)
      .filter((name) => !onlyProjects || onlyProjects.includes(name))
      .sort();
  }

  // The agent name for the whole workspace: its folder's name, unless a
  // project inside it has that name too.
  function wholeName(projects: string[]): string {
    const name = path.basename(workspace());
    return projects.some((p) => p.toLowerCase() === name.toLowerCase())
      ? `${name} (whole workspace)`
      : name;
  }

  // Match a project name from the model against real folders, case-insensitively,
  // and make sure the resolved path stays inside the workspace. "." (or the
  // workspace's own name) is the whole workspace.
  async function resolveProject(
    name: string,
  ): Promise<{ project: string; cwd: string }> {
    const projects = await listProjects();
    const wanted = name.trim().toLowerCase();
    const folder = await realpath(root());
    if (!onlyProjects) {
      const whole = wholeName(projects);
      if (wanted === WHOLE_WORKSPACE || wanted === whole.toLowerCase())
        return { project: whole, cwd: folder };
    }
    const project = projects.find((p) => p.toLowerCase() === wanted);
    if (!project) {
      throw new Error(
        `No project named "${name}". Known projects: ${projects.join(', ')}.`,
      );
    }
    const cwd = await realpath(path.join(folder, project));
    if (path.dirname(cwd) !== folder)
      throw new Error(`"${name}" is outside ${workspace()}.`);
    return { project, cwd };
  }

  return {
    // Not an orchestrator tool: Start again on a stopped card. The folder is
    // resolved in the current workspace, which may have changed since the
    // agent ran, so an agent is never started outside it.
    async restartAgent(id: string): Promise<void> {
      const view = manager.get(id);
      if (!view) throw new Error(`No agent for ${id}.`);
      const { cwd } = await resolveProject(view.project);
      manager.restart(id, cwd);
    },

    async listProjects(): Promise<string> {
      const projects = await listProjects();
      const list = `The workspace is ${workspace()}. Agents can't reach anything outside it. Projects in it: ${projects.join(', ')}`;
      if (onlyProjects) return list;
      return `${list}\nFor a task across several projects, use project "${WHOLE_WORKSPACE}" (the whole workspace, named "${wholeName(projects)}"): one agent that can see every project.`;
    },

    // Returns as soon as the task is queued; the agent works in the background.
    async startAgent(args: {
      project: string;
      task: string;
      title?: string;
      new_agent?: boolean;
    }): Promise<string> {
      const { project, cwd } = await resolveProject(args.project);
      const { outcome, id } = manager.start(project, cwd, args.task, {
        newAgent: args.new_agent,
        title: args.title,
      });
      if (outcome === 'sent') {
        return `An agent was already running in ${project} (${id}); sent it the task as a follow-up.`;
      }
      return id !== project
        ? `Started a new subagent ${id} in ${project} (${cwd}). It is working in the background, and can only reach files in that folder.`
        : `Started an agent in ${project} (${cwd}). It is working in the background, and can only reach files in that folder.`;
    },

    async sendToAgent(args: {
      project: string;
      message: string;
    }): Promise<string> {
      const byId = manager
        .list()
        .find((a) => a.id.toLowerCase() === args.project.trim().toLowerCase());
      if (byId && byId.status !== 'stopped' && byId.status !== 'error') {
        manager.send(byId.id, args.message);
        return `Sent to the ${byId.id} agent.`;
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
        return `Multiple agents are running in ${project} (${running.map((a) => a.id).join(', ')}). Specify the agent ID.`;
      }
      manager.send(running[0].id, args.message);
      return `Sent to the ${running[0].id} agent.`;
    },

    async getStatus(args: { project?: string }): Promise<string> {
      if (args.project) {
        const byId = manager
          .list()
          .find(
            (a) => a.id.toLowerCase() === args.project!.trim().toLowerCase(),
          );
        if (byId && byId.id !== byId.project) return summarize(byId);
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

// Short status text for the model: kept small because it costs context and usage.
export function summarize(view: AgentView): string {
  const label =
    view.id !== view.project ? `${view.id} (${view.project})` : view.project;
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
  const recent = view.activity
    .slice(-5)
    .map((entry) => `- ${clock(entry.time)} ${entry.text}`);
  if (recent.length) lines.push('Recent activity:', ...recent);
  return lines.join('\n');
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
        'Start a Claude Code agent in a project folder with a task. Returns immediately; the agent works in the background. An agent can only reach its own folder. Only a few agents can run at once, so for a task across several projects start one agent with project "." (the whole workspace), never one per project.',
        {
          project: z
            .string()
            .describe(
              'Project folder name, exactly as list_projects returns it, or "." for the whole workspace',
            ),
          task: z
            .string()
            .describe('What the agent should do, in clear instructions'),
          title: z
            .string()
            .min(1)
            .optional()
            .describe('Optional short 3-6 word task label for the UI card'),
          new_agent: z
            .boolean()
            .optional()
            .describe(
              'Set true to start an additional parallel subagent in the same project',
            ),
        },
        (args) => run(() => handlers.startAgent(args)),
      ),
      sdk.tool(
        'send_to_agent',
        'Send a follow-up message to a running agent by project folder name or subagent ID (such as "billing#2").',
        {
          project: z
            .string()
            .describe('Project folder name or subagent ID (e.g. "billing#2")'),
          message: z.string().describe('The follow-up message'),
        },
        (args) => run(() => handlers.sendToAgent(args)),
      ),
      sdk.tool(
        'get_status',
        'Get the status and recent activity of one project or subagent, or of all agents when project is omitted.',
        {
          project: z
            .string()
            .optional()
            .describe(
              'Project folder name or subagent ID; omit for all agents',
            ),
        },
        (args) => run(() => handlers.getStatus(args)),
      ),
    ],
  });
}
