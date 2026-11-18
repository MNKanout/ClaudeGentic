import { describe, expect, it } from 'vitest';
import type { McpSdkServerConfigWithInstance } from '@anthropic-ai/claude-agent-sdk';
import { Orchestrator } from './orchestrator';
import { fakeQuery, tick } from './testing';

const server = {
  type: 'sdk',
  name: 'orchestrator',
} as unknown as McpSdkServerConfigWithInstance;

function setup() {
  const { queryFn, sessions } = fakeQuery();
  const orchestrator = new Orchestrator(queryFn, server, 'haiku');
  const replies: string[] = [];
  const errors: string[] = [];
  orchestrator.on('reply', (text) => replies.push(text));
  orchestrator.on('failure', (text) => errors.push(text));
  return { orchestrator, sessions, replies, errors };
}

describe('Orchestrator', () => {
  it('runs a tools-only session on the configured model', async () => {
    const { orchestrator, sessions } = setup();
    orchestrator.send('what projects do I have?');
    await tick();

    const { options } = sessions[0];
    expect(options.model).toBe('haiku');
    expect(options.tools).toEqual([]);
    expect(options.settingSources).toEqual([]);
    expect(options.mcpServers).toEqual({ orchestrator: server });
    expect(options.allowedTools).toEqual([
      'mcp__orchestrator__list_projects',
      'mcp__orchestrator__start_agent',
      'mcp__orchestrator__send_to_agent',
      'mcp__orchestrator__get_status',
    ]);
    expect(
      Object.keys(options.env!).some((k) => k.startsWith('ANTHROPIC_')),
    ).toBe(false);
    expect(sessions[0].prompt[0].origin).toEqual({ kind: 'human' });
    expect(options.includePartialMessages).toBe(true);
  });

  it('emits replies and tracks when it is busy', async () => {
    const { orchestrator, sessions, replies } = setup();
    orchestrator.send('hi');
    expect(orchestrator.isBusy()).toBe(true);

    sessions[0].emit({
      type: 'assistant',
      parent_tool_use_id: null,
      message: { content: [{ type: 'text', text: 'Hello there.' }] },
    });
    sessions[0].emit({
      type: 'result',
      subtype: 'success',
      is_error: false,
      result: 'Hello there.',
    });
    await tick();

    expect(replies).toEqual(['Hello there.']);
    expect(orchestrator.isBusy()).toBe(false);
  });

  it('reuses one session for follow-up messages', async () => {
    const { orchestrator, sessions } = setup();
    orchestrator.send('one');
    orchestrator.send('two');
    await tick();

    expect(sessions).toHaveLength(1);
    expect(sessions[0].prompt.map((m) => m.message.content)).toEqual([
      'one',
      'two',
    ]);
  });

  it('reports a failure and starts a new session on the next message', async () => {
    const { orchestrator, sessions, errors } = setup();
    orchestrator.send('one');
    sessions[0].fail(new Error('OAuth session expired'));
    await tick();

    expect(errors).toEqual(['The orchestrator failed: OAuth session expired']);
    expect(orchestrator.isBusy()).toBe(false);

    orchestrator.send('two');
    expect(sessions).toHaveLength(2);
  });

  it('reports a session that cannot start instead of throwing', () => {
    const orchestrator = new Orchestrator(
      () => {
        throw new Error('Native CLI binary not found');
      },
      server,
      'haiku',
    );
    const errors: string[] = [];
    orchestrator.on('failure', (text) => errors.push(text));

    expect(() => orchestrator.send('hi')).not.toThrow();
    expect(errors).toEqual([
      'The orchestrator could not start: Native CLI binary not found',
    ]);
    expect(orchestrator.isBusy()).toBe(false);
  });

  it('streams each finished sentence while the reply is being written', async () => {
    const { orchestrator, sessions } = setup();
    const sentences: string[] = [];
    orchestrator.on('sentence', (text) => sentences.push(text));
    orchestrator.send('start an agent in vo-sandbox');
    const delta = (text: string, parent: string | null = null) =>
      sessions[0].emit({
        type: 'stream_event',
        parent_tool_use_id: parent,
        event: {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'text_delta', text },
        },
      });
    sessions[0].emit({
      type: 'stream_event',
      parent_tool_use_id: null,
      event: { type: 'message_start', message: {} },
    });
    delta('On it, start');
    delta('ing vo-sandbox. I will');
    await tick();
    expect(sentences).toEqual(['On it, starting vo-sandbox.']);
    delta('Subagent text. ', 'tool-1'); // not the orchestrator's own reply
    delta(' check back');
    sessions[0].emit({
      type: 'stream_event',
      parent_tool_use_id: null,
      event: { type: 'content_block_stop', index: 0 },
    });
    await tick();
    expect(sentences).toEqual([
      'On it, starting vo-sandbox.',
      'I will check back',
    ]);
  });

  it('interrupts the reply in progress without reporting a failure', async () => {
    const { orchestrator, sessions, errors } = setup();
    await orchestrator.interrupt(); // nothing in progress: no-op
    orchestrator.send('tell me everything');
    await tick();
    await orchestrator.interrupt();
    expect(sessions[0].interrupts).toBe(1);
    sessions[0].emit({
      type: 'result',
      subtype: 'error_during_execution',
      is_error: true,
    });
    await tick();
    expect(errors).toEqual([]);
    expect(orchestrator.isBusy()).toBe(false);

    // A later genuine failure is still reported.
    orchestrator.send('again');
    sessions[0].emit({
      type: 'result',
      subtype: 'error_max_turns',
      is_error: true,
    });
    await tick();
    expect(errors).toEqual(['The orchestrator stopped: error_max_turns']);
  });

  it('stops at once if the session would use an API key', async () => {
    const { orchestrator, sessions, errors } = setup();
    orchestrator.send('hi');
    sessions[0].emit({
      type: 'system',
      subtype: 'init',
      apiKeySource: 'ANTHROPIC_API_KEY',
    });
    await tick();
    expect(sessions[0].closed).toBe(true);
    expect(errors[0]).toContain('would use an API key (ANTHROPIC_API_KEY)');
  });

  it('carries on when the session uses the subscription login', async () => {
    const { orchestrator, sessions, errors } = setup();
    orchestrator.send('hi');
    sessions[0].emit({ type: 'system', subtype: 'init', apiKeySource: 'none' });
    await tick();
    expect(sessions[0].closed).toBe(false);
    expect(errors).toEqual([]);
  });

  it('can start its session ahead of the first message', async () => {
    const { orchestrator, sessions } = setup();
    orchestrator.start();
    orchestrator.start();
    await tick();
    expect(sessions).toHaveLength(1);
    expect(sessions[0].prompt).toEqual([]);
    expect(orchestrator.isBusy()).toBe(false);
    orchestrator.send('hi');
    await tick();
    expect(sessions).toHaveLength(1);
    expect(sessions[0].prompt.map((m) => m.message.content)).toEqual(['hi']);
  });
});
