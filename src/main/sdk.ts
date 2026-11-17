// Shared helpers for running Claude Agent SDK sessions from the main process.
import type { SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';

export type Sdk = typeof import('@anthropic-ai/claude-agent-sdk');

let sdkPromise: Promise<Sdk> | undefined;

// The SDK is ESM-only while the main process is bundled as CommonJS, so it is
// kept external (vite.main.config.mts) and loaded with a dynamic import.
export function loadSdk(): Promise<Sdk> {
  sdkPromise ??= import('@anthropic-ai/claude-agent-sdk');
  return sdkPromise;
}

// Environment for every SDK process. ANTHROPIC_* variables (an API key, a
// custom base URL) would silently bill the paid API instead of the Claude Max
// login, and CLAUDE* variables from a parent Claude Code session would borrow
// its login. The SDK's `env` option replaces the environment, so keep the rest.
export function cleanEnv(
  source: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(source)) {
    if (value === undefined) continue;
    if (key.startsWith('ANTHROPIC_') || key.startsWith('CLAUDE')) continue;
    env[key] = value;
  }
  return env;
}

// Build a user message for a streaming-input session. Text typed by the user
// is stamped as human; text relayed by the orchestrator is model-written, so it
// is left unattributed, which the SDK treats conservatively.
export function userMessage(text: string, fromHuman: boolean): SDKUserMessage {
  return {
    type: 'user',
    message: { role: 'user', content: text },
    parent_tool_use_id: null,
    ...(fromHuman ? { origin: { kind: 'human' } } : {}),
  } as SDKUserMessage;
}

// An endless async queue of user messages: the prompt of a long-lived
// streaming-input session. push() adds a message; close() ends the session.
export class MessageQueue implements AsyncIterable<SDKUserMessage> {
  private items: SDKUserMessage[] = [];
  private waiting: ((result: IteratorResult<SDKUserMessage>) => void)[] = [];
  private closed = false;

  push(message: SDKUserMessage): void {
    if (this.closed) return;
    const resolve = this.waiting.shift();
    if (resolve) resolve({ value: message, done: false });
    else this.items.push(message);
  }

  close(): void {
    this.closed = true;
    for (const resolve of this.waiting.splice(0)) {
      resolve({ value: undefined, done: true });
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<SDKUserMessage> {
    return {
      next: () => {
        const item = this.items.shift();
        if (item) return Promise.resolve({ value: item, done: false });
        if (this.closed)
          return Promise.resolve({ value: undefined, done: true });
        return new Promise((resolve) => this.waiting.push(resolve));
      },
    };
  }
}
