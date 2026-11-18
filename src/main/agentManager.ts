// Runs one Claude Agent SDK session per project and keeps a live, in-memory
// view of each (status, recent activity, last result) built from the messages
// the SDK already streams. Status questions read this view, so they cost no
// extra agent calls and nothing polls.
import { EventEmitter } from 'node:events';
import type {
  CanUseTool,
  Options,
  SDKMessage,
  SDKUserMessage,
} from '@anthropic-ai/claude-agent-sdk';
import type { AgentView } from '../shared/types';
import { MessageQueue, cleanEnv, userMessage } from './sdk';

export type QueryFn = (params: {
  prompt: AsyncIterable<SDKUserMessage>;
  options: Options;
}) => AsyncIterable<SDKMessage> & {
  close(): void;
  interrupt(): Promise<unknown>;
};

type Agent = {
  view: AgentView;
  queue: MessageQueue;
  session: { close(): void };
  deniedTools: Set<string>;
};

const MAX_ACTIVITY = 50;
const MAX_TEXT = 300;

// Until approvals arrive (Phase 4) every tool call that needs permission is
// refused, and the agent is told so it can carry on without it.
const DENY_MESSAGE =
  'Approvals are not available yet, so this action was not allowed. ' +
  'Continue without it, or explain what you would need.';

export class AgentManager extends EventEmitter {
  private agents = new Map<string, Agent>();

  constructor(private queryFn: QueryFn) {
    super();
  }

  get(project: string): AgentView | undefined {
    return this.agents.get(project)?.view;
  }

  list(): AgentView[] {
    return [...this.agents.values()].map((agent) => agent.view);
  }

  // Start an agent in `cwd` with a first task. If one is already running for
  // this project, the task becomes a follow-up message instead.
  start(project: string, cwd: string, task: string): 'started' | 'sent' {
    if (this.isRunning(project)) {
      this.send(project, task);
      return 'sent';
    }
    this.agents.get(project)?.session.close();

    const queue = new MessageQueue();
    const agent: Agent = {
      view: {
        project,
        status: 'starting',
        startedAt: Date.now(),
        activity: [],
      },
      queue,
      session: { close: () => {} },
      deniedTools: new Set(),
    };
    this.agents.set(project, agent);
    this.log(agent, `Task: ${task}`);

    const canUseTool: CanUseTool = async (toolName, input, options) => {
      agent.deniedTools.add(toolName);
      this.log(
        agent,
        `Not allowed (needs approval): ${options.title ?? describeTool(toolName, input)}`,
      );
      return { behavior: 'deny', message: DENY_MESSAGE };
    };

    // No `model` or `settingSources`: agents behave like a normal Claude Code
    // session in that folder (the user's model, settings and CLAUDE.md).
    let session: ReturnType<QueryFn>;
    try {
      session = this.queryFn({
        prompt: queue,
        // An explicit mode: a project's own settings may not pick one (such
        // as bypassPermissions) for an agent started by voice.
        options: {
          cwd,
          env: cleanEnv(),
          canUseTool,
          permissionMode: 'default',
        },
      });
    } catch (err) {
      this.fail(agent, err);
      throw err;
    }
    agent.session = session;
    queue.push(userMessage(task, false));
    void this.consume(agent, session);
    return 'started';
  }

  // True while the agent's session is alive and can take messages.
  isRunning(project: string): boolean {
    const status = this.agents.get(project)?.view.status;
    return status !== undefined && status !== 'error' && status !== 'stopped';
  }

  // Send a follow-up message to a running agent.
  send(project: string, text: string): void {
    const agent = this.agents.get(project);
    if (!agent || !this.isRunning(project)) {
      throw new Error(`No agent is running for ${project}.`);
    }
    agent.queue.push(userMessage(text, false));
    agent.view.status = 'working';
    this.log(agent, `Follow-up: ${text}`);
  }

  closeAll(): void {
    for (const agent of this.agents.values()) {
      agent.queue.close();
      agent.session.close();
    }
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
      // Keep an earlier, more specific error if there is one.
      if (agent.view.status !== 'error') this.fail(agent, err);
    }
    this.changed();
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
        return;
      }
      if (message.permissionMode === 'bypassPermissions') {
        agent.queue.close();
        agent.session.close();
        this.fail(
          agent,
          new Error(
            'Stopped: the agent started in Bypass mode, which only the config file or a click on its card may set.',
          ),
        );
        return;
      }
      view.status = 'working';
      this.changed();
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
        view.lastResult = truncate(message.result);
        // The result usually repeats the agent's last message; show it once.
        const last = view.activity.at(-1);
        if (last && last.text === view.lastResult) view.activity.pop();
        this.log(agent, `Finished: ${view.lastResult}`);
      } else {
        view.status = 'error';
        view.error = truncate(
          message.subtype === 'success'
            ? message.result
            : `Stopped early (${message.subtype})`,
        );
        this.log(agent, `Error: ${view.error}`);
      }
    }
  }

  private log(agent: Agent, text: string): void {
    agent.view.activity.push({ time: Date.now(), text: truncate(text) });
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

function truncate(text: string, max = MAX_TEXT): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}
