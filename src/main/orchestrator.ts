// The orchestrator: one long-lived Agent SDK session that hears the user,
// answers directly, or uses its tools to start and check project agents. It
// has no file or shell tools of its own.
import { EventEmitter } from 'node:events';
import type { McpSdkServerConfigWithInstance } from '@anthropic-ai/claude-agent-sdk';
import type { QueryFn } from './agentManager';
import { MessageQueue, cleanEnv, userMessage } from './sdk';
import { TOOL_NAMES, TOOL_SERVER } from './tools';

const SYSTEM_PROMPT = `You are a voice assistant that manages Claude Code agents working in the user's software projects.

Your replies will be spoken aloud, so keep each one to one to three short sentences in plain words. No markdown, lists, code or file paths unless asked.

- When the user names a project, call list_projects if you are not sure of the exact folder name, and match it.
- Before calling start_agent or send_to_agent, first say a brief acknowledgement such as "On it, starting billing."
- Write agent tasks as clear, complete instructions.
- Agents work in the background. Never wait for them; say you'll check later or that the user can ask for status.
- For status questions, call get_status and summarize the important part briefly.
- Only report what the tools tell you. Never invent agent activity.`;

export class Orchestrator extends EventEmitter {
  private queue?: MessageQueue;
  private session?: { close(): void };
  private busy = false;

  constructor(
    private queryFn: QueryFn,
    private toolServer: McpSdkServerConfigWithInstance,
    private model: string,
  ) {
    super();
  }

  isBusy(): boolean {
    return this.busy;
  }

  // Send what the user typed (later: said). Starts the session on first use,
  // or again after a failure.
  send(text: string): void {
    try {
      if (!this.queue) this.startSession();
    } catch (err) {
      this.emit(
        'failure',
        `The orchestrator could not start: ${err instanceof Error ? err.message : String(err)}`,
      );
      return;
    }
    this.queue!.push(userMessage(text, true));
    this.setBusy(true);
  }

  close(): void {
    this.queue?.close();
    this.session?.close();
    this.queue = undefined;
    this.session = undefined;
  }

  private startSession(): void {
    const queue = new MessageQueue();
    const session = this.queryFn({
      prompt: queue,
      options: {
        model: this.model,
        systemPrompt: SYSTEM_PROMPT,
        env: cleanEnv(),
        tools: [],
        settingSources: [],
        mcpServers: { [TOOL_SERVER]: this.toolServer },
        allowedTools: TOOL_NAMES.map((name) => `mcp__${TOOL_SERVER}__${name}`),
        persistSession: false,
      },
    });
    this.queue = queue;
    this.session = session;
    void this.consume(session);
  }

  private async consume(session: ReturnType<QueryFn>): Promise<void> {
    try {
      for await (const message of session) {
        if (
          message.type === 'assistant' &&
          message.parent_tool_use_id === null
        ) {
          for (const block of message.message.content) {
            if (block.type === 'text' && block.text.trim())
              this.emit('reply', block.text.trim());
          }
        } else if (message.type === 'result') {
          if (message.subtype !== 'success' || message.is_error) {
            this.emit(
              'failure',
              `The orchestrator stopped: ${message.subtype === 'success' ? message.result : message.subtype}`,
            );
          }
          this.setBusy(false);
        }
      }
    } catch (err) {
      this.emit(
        'failure',
        `The orchestrator failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    // The session ended or failed: start a fresh one on the next message.
    if (this.session === session) {
      this.queue?.close();
      this.queue = undefined;
      this.session = undefined;
      this.setBusy(false);
    }
  }

  private setBusy(busy: boolean): void {
    if (this.busy === busy) return;
    this.busy = busy;
    this.emit('busy', busy);
  }
}
