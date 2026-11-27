// Test helper: a fake Agent SDK session whose messages the test pushes by hand.
import type {
  Options,
  SDKMessage,
  SDKUserMessage,
} from '@anthropic-ai/claude-agent-sdk';
import type { QueryFn } from './agentManager';

export class FakeSession implements AsyncIterable<SDKMessage> {
  prompt: SDKUserMessage[] = [];
  closed = false;
  private pending: SDKMessage[] = [];
  private waiting?: (result: IteratorResult<SDKMessage>) => void;
  private failure?: Error;

  constructor(
    promptSource: AsyncIterable<SDKUserMessage>,
    public options: Options,
  ) {
    void (async () => {
      for await (const message of promptSource) this.prompt.push(message);
    })();
  }

  emit(message: Record<string, unknown>): void {
    const sdkMessage = message as unknown as SDKMessage;
    if (this.waiting) {
      this.waiting({ value: sdkMessage, done: false });
      this.waiting = undefined;
    } else this.pending.push(sdkMessage);
  }

  fail(error: Error): void {
    this.failure = error;
    this.waiting?.({ value: undefined, done: true });
  }

  interrupts = 0;

  async interrupt(): Promise<void> {
    this.interrupts++;
  }

  modes: string[] = [];
  // Set to make setPermissionMode calls fail.
  modeFailure?: Error;
  // Set to hold setPermissionMode calls until it resolves.
  modeGate?: Promise<void>;

  async setPermissionMode(mode: string): Promise<void> {
    this.modes.push(mode);
    await this.modeGate;
    if (this.modeFailure) throw this.modeFailure;
  }

  // What accountInfo() reports: a Max login unless a test changes it.
  account: Record<string, unknown> = {
    subscriptionType: 'Claude Max',
    apiProvider: 'firstParty',
  };
  async accountInfo(): Promise<never> {
    // Answers a moment later, like Claude Code: a test may set it first.
    await Promise.resolve();
    return this.account as never;
  }

  // What supportedCommands() lists: none unless a test sets some.
  commands: Record<string, unknown>[] = [];
  async supportedCommands(): Promise<never> {
    await Promise.resolve();
    return this.commands as never;
  }

  close(): void {
    this.closed = true;
    this.waiting?.({ value: undefined, done: true });
  }

  [Symbol.asyncIterator](): AsyncIterator<SDKMessage> {
    return {
      next: () => {
        const message = this.pending.shift();
        if (message) return Promise.resolve({ value: message, done: false });
        if (this.closed)
          return Promise.resolve({ value: undefined, done: true });
        return new Promise((resolve, reject) => {
          this.waiting = resolve;
          if (this.failure) reject(this.failure);
        }).then((result) => {
          if (this.failure) throw this.failure;
          return result as IteratorResult<SDKMessage>;
        });
      },
    };
  }
}

export function fakeQuery(): { queryFn: QueryFn; sessions: FakeSession[] } {
  const sessions: FakeSession[] = [];
  const queryFn: QueryFn = ({ prompt, options }) => {
    const session = new FakeSession(prompt, options);
    sessions.push(session);
    return session;
  };
  return { queryFn, sessions };
}

export const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
