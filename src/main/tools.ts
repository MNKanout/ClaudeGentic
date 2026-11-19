// The orchestrator's tools. The handlers are plain functions (easy to test);
// buildToolServer() wraps them as an in-process MCP server for the SDK.
import { readdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import type { AgentView } from '../shared/types';
import type { AgentManager } from './agentManager';
import { MODE_LABEL } from './permissions';
import type { Sdk } from './sdk';

export const TOOL_SERVER = 'orchestrator';
export const TOOL_NAMES = [
  'list_projects',
  'start_agent',
  'send_to_agent',
  'get_status',
];

export type ToolHandlers = ReturnType<typeof createToolHandlers>;

// onlyProjects: automated tests limit the orchestrator to these folders, so
// a misheard project name can never start an agent in a real project.
export function createToolHandlers(
  manager: AgentManager,
  projectsRoot: string,
  onlyProjects?: string[],
) {
  async function listProjects(): Promise<string[]> {
    const entries = await readdir(projectsRoot, { withFileTypes: true });
    return entries
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
      .map((entry) => entry.name)
      .filter((name) => !onlyProjects || onlyProjects.includes(name))
      .sort();
  }

  // Match a project name from the model against real folders, case-insensitively,
  // and make sure the resolved path stays inside the projects root.
  async function resolveProject(
    name: string,
  ): Promise<{ project: string; cwd: string }> {
    const projects = await listProjects();
    const project = projects.find(
      (p) => p.toLowerCase() === name.trim().toLowerCase(),
    );
    if (!project) {
      throw new Error(
        `No project named "${name}". Known projects: ${projects.join(', ')}.`,
      );
    }
    const root = await realpath(projectsRoot);
    const cwd = await realpath(path.join(projectsRoot, project));
    if (path.dirname(cwd) !== root)
      throw new Error(`"${name}" is outside ${projectsRoot}.`);
    return { project, cwd };
  }

  return {
    async listProjects(): Promise<string> {
      const projects = await listProjects();
      return `Projects in ${projectsRoot}: ${projects.join(', ')}`;
    },

    // Returns as soon as the task is queued; the agent works in the background.
    async startAgent(args: { project: string; task: string }): Promise<string> {
      const { project, cwd } = await resolveProject(args.project);
      const outcome = manager.start(project, cwd, args.task);
      return outcome === 'started'
        ? `Started an agent in ${project}. It is working in the background.`
        : `An agent was already running in ${project}; sent it the task as a follow-up.`;
    },

    async sendToAgent(args: {
      project: string;
      message: string;
    }): Promise<string> {
      const { project } = await resolveProject(args.project);
      if (!manager.isRunning(project)) {
        return `No agent is running in ${project}. Use start_agent to start one.`;
      }
      manager.send(project, args.message);
      return `Sent to the ${project} agent.`;
    },

    async getStatus(args: { project?: string }): Promise<string> {
      if (args.project) {
        const { project } = await resolveProject(args.project);
        const view = manager.get(project);
        return view
          ? summarize(view)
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
  const lines = [
    `${view.project}: ${view.status}, started ${clock(view.startedAt)}, mode ${MODE_LABEL[view.mode]}.`,
  ];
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
        'Start a Claude Code agent in a project folder with a task. Returns immediately; the agent works in the background.',
        {
          project: z
            .string()
            .describe(
              'Project folder name, exactly as list_projects returns it',
            ),
          task: z
            .string()
            .describe('What the agent should do, in clear instructions'),
        },
        (args) => run(() => handlers.startAgent(args)),
      ),
      sdk.tool(
        'send_to_agent',
        'Send a follow-up message to the agent already running in a project.',
        {
          project: z.string().describe('Project folder name'),
          message: z.string().describe('The follow-up message'),
        },
        (args) => run(() => handlers.sendToAgent(args)),
      ),
      sdk.tool(
        'get_status',
        'Get the status and recent activity of one project agent, or of all agents when project is omitted.',
        {
          project: z
            .string()
            .optional()
            .describe('Project folder name; omit for all agents'),
        },
        (args) => run(() => handlers.getStatus(args)),
      ),
    ],
  });
}
