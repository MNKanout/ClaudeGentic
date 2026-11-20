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
    expect(options.permissionMode).toBe('default'); // never Auto by default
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

describe('Orchestrator, more cases', () => {
  const stream = (
    session: { emit(message: Record<string, unknown>): void },
    event: Record<string, unknown>,
    parent: string | null = null,
  ) =>
    session.emit({
      type: 'stream_event',
      parent_tool_use_id: parent,
      event,
    });
  const text = (t: string) => ({
    type: 'content_block_delta',
    index: 0,
    delta: { type: 'text_delta', text: t },
  });
  const stop = { type: 'content_block_stop', index: 0 };
  const start = { type: 'message_start', message: {} };

  it('streams sentences across text blocks, tool calls and messages', async () => {
    const { orchestrator, sessions } = setup();
    const sentences: string[] = [];
    orchestrator.on('sentence', (s) => sentences.push(s));
    orchestrator.send('start billing and tell me when');
    const s = sessions[0];
    stream(s, start);
    stream(s, text('On it, starting billing'));
    stream(s, stop); // no full stop: the block's end finishes it
    stream(s, {
      type: 'content_block_start',
      index: 1,
      content_block: { type: 'tool_use', id: 't1', name: 'start_agent' },
    });
    stream(s, {
      type: 'content_block_delta',
      index: 1,
      delta: {
        type: 'input_json_delta',
        partial_json: '{"project": "billing. x"}',
      },
    });
    stream(s, { type: 'content_block_stop', index: 1 });
    stream(s, { type: 'message_stop' });
    stream(s, start); // the reply after the tool result
    stream(s, {
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'thinking_delta', thinking: 'Should I. Yes. ' },
    });
    stream(s, text('Started. It is '));
    stream(s, text('working'));
    stream(s, stop);
    await tick();
    expect(sentences).toEqual([
      'On it, starting billing',
      'Started.',
      'It is working',
    ]);
  });

  it('drops the unfinished text of a message cut off by a new one', async () => {
    const { orchestrator, sessions } = setup();
    const sentences: string[] = [];
    orchestrator.on('sentence', (s) => sentences.push(s));
    orchestrator.send('tell me everything');
    stream(sessions[0], start);
    stream(sessions[0], text('First part. And half a sent'));
    stream(sessions[0], start); // interrupted: no content_block_stop came
    stream(sessions[0], text('Okay.'));
    stream(sessions[0], stop);
    await tick();
    expect(sentences).toEqual(['First part.', 'Okay.']);
  });

  it('only interrupts a reply that is still being written', async () => {
    const { orchestrator, sessions, errors } = setup();
    await orchestrator.interrupt(); // no session yet
    orchestrator.start();
    await orchestrator.interrupt(); // a session, but idle
    orchestrator.send('hi');
    sessions[0].emit({
      type: 'result',
      subtype: 'success',
      is_error: false,
      result: 'Hi.',
    });
    await tick();
    await orchestrator.interrupt(); // the reply already finished
    expect(sessions[0].interrupts).toBe(0);

    // No interrupt was flagged, so a real failure is still reported.
    orchestrator.send('again');
    sessions[0].emit({
      type: 'result',
      subtype: 'error_during_execution',
      is_error: true,
    });
    await tick();
    expect(errors).toEqual([
      'The orchestrator stopped: error_during_execution',
    ]);
  });

  it('reports an interrupt that fails', async () => {
    const { orchestrator, sessions, errors } = setup();
    orchestrator.send('tell me everything');
    sessions[0].interrupt = async () => {
      throw new Error('CLI gone');
    };
    await orchestrator.interrupt();
    expect(errors).toEqual(['Could not interrupt the orchestrator: CLI gone']);
  });

  it('reports a success result that is marked as an error', async () => {
    const { orchestrator, sessions, errors } = setup();
    orchestrator.send('hi');
    sessions[0].emit({
      type: 'result',
      subtype: 'success',
      is_error: true,
      result: 'Usage limit reached',
    });
    await tick();
    expect(errors).toEqual(['The orchestrator stopped: Usage limit reached']);
  });

  it('reports busy changes and replies only with its own words', async () => {
    const { orchestrator, sessions, replies } = setup();
    const busy: boolean[] = [];
    orchestrator.on('busy', (b) => busy.push(b));
    orchestrator.send('hi');
    sessions[0].emit({
      type: 'assistant',
      parent_tool_use_id: 'tool-1',
      message: { content: [{ type: 'text', text: 'Subagent text.' }] },
    });
    sessions[0].emit({
      type: 'assistant',
      parent_tool_use_id: null,
      message: {
        content: [
          { type: 'text', text: '  On it.  ' },
          { type: 'tool_use', id: 't1', name: 'start_agent', input: {} },
          { type: 'text', text: '   ' },
        ],
      },
    });
    sessions[0].emit({
      type: 'result',
      subtype: 'success',
      is_error: false,
      result: 'On it.',
    });
    await tick();
    expect(replies).toEqual(['On it.']);
    expect(busy).toEqual([true, false]);
  });

  it('stops a session that does not say which login it uses', async () => {
    const { orchestrator, sessions, errors } = setup();
    orchestrator.send('hi');
    sessions[0].emit({ type: 'system', subtype: 'init' });
    await tick();
    expect(sessions[0].closed).toBe(true);
    expect(errors[0]).toContain('would use an API key (undefined)');
  });

  it('stays stopped for good once a session would use an API key', async () => {
    const { orchestrator, sessions, errors } = setup();
    orchestrator.send('hi');
    sessions[0].emit({
      type: 'system',
      subtype: 'init',
      apiKeySource: 'user',
    });
    await tick();
    await tick();
    expect(orchestrator.isBusy()).toBe(false);
    orchestrator.send('hi again');
    orchestrator.start();
    expect(sessions).toHaveLength(1); // never tries again
    expect(errors).toHaveLength(2);
    expect(errors[1]).toContain('paid API');
  });

  it('explains an expired login instead of showing the raw error', async () => {
    const { orchestrator, sessions, errors, replies } = setup();
    orchestrator.send('hi');
    sessions[0].emit({
      type: 'assistant',
      parent_tool_use_id: null,
      error: 'authentication_failed',
      message: { content: [{ type: 'text', text: 'API Error: 401' }] },
    });
    await tick();
    expect(replies).toEqual([]);
    expect(errors[0]).toContain('claude auth login');
  });

  it('reports a session that cannot start early, and tries again on send', () => {
    let calls = 0;
    const orchestrator = new Orchestrator(
      () => {
        calls++;
        throw new Error('Native CLI binary not found');
      },
      server,
      'haiku',
    );
    const errors: string[] = [];
    orchestrator.on('failure', (text) => errors.push(text));
    expect(() => orchestrator.start()).not.toThrow();
    expect(() => orchestrator.send('hi')).not.toThrow();
    expect(calls).toBe(2);
    expect(errors).toEqual([
      'The orchestrator could not start: Native CLI binary not found',
      'The orchestrator could not start: Native CLI binary not found',
    ]);
    expect(orchestrator.isBusy()).toBe(false);
  });
});

describe('Orchestrator, refusal and API errors', () => {
  const apiError = (error: string, parent: string | null = null) => ({
    type: 'assistant',
    parent_tool_use_id: parent,
    error,
    message: { content: [{ type: 'text', text: `API Error: ${error}` }] },
  });
  // What the CLI sends after an API error ends the turn: a 'success' result
  // marked is_error, carrying the raw error text.
  const errorResult = (error: string) => ({
    type: 'result',
    subtype: 'success',
    is_error: true,
    result: `API Error: ${error}`,
    api_error: error,
  });

  it.each([
    ['authentication_failed', 'claude auth login'],
    ['rate_limit', 'usage limit reached'],
    [
      'oauth_org_not_allowed',
      'Claude could not answer (oauth_org_not_allowed).',
    ],
    ['account_on_hold', 'Claude could not answer (account_on_hold).'],
    [
      'verification_required',
      'Claude could not answer (verification_required).',
    ],
    ['billing_error', 'Claude could not answer (billing_error).'],
    ['overloaded', 'Claude could not answer (overloaded).'],
    ['invalid_request', 'Claude could not answer (invalid_request).'],
    ['model_not_found', 'Claude could not answer (model_not_found).'],
    ['server_error', 'Claude could not answer (server_error).'],
    ['unknown', 'Claude could not answer (unknown).'],
    ['max_output_tokens', 'Claude could not answer (max_output_tokens).'],
    [
      'cloud_credential_error',
      'Claude could not answer (cloud_credential_error).',
    ],
  ])(
    'explains a %s error without showing its raw text',
    async (error, expected) => {
      const { orchestrator, sessions, errors, replies } = setup();
      orchestrator.send('hi');
      sessions[0].emit(apiError(error));
      await tick();
      expect(replies).toEqual([]);
      expect(errors).toHaveLength(1);
      expect(errors[0]).toContain(expected);
      expect(errors[0]).not.toContain('API Error');
    },
  );

  it('reports an API error once, not again with its raw text when the turn ends', async () => {
    const { orchestrator, sessions, errors } = setup();
    orchestrator.send('hi');
    sessions[0].emit(apiError('authentication_failed'));
    sessions[0].emit(errorResult('authentication_failed'));
    await tick();
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain('claude auth login');
    expect(errors.join(' ')).not.toContain('API Error');
    expect(orchestrator.isBusy()).toBe(false);
  });

  it('reports the next turn failing after an API error was reported', async () => {
    const { orchestrator, sessions, errors } = setup();
    orchestrator.send('hi');
    sessions[0].emit(apiError('overloaded'));
    sessions[0].emit(errorResult('overloaded'));
    orchestrator.send('again');
    sessions[0].emit({
      type: 'result',
      subtype: 'success',
      is_error: true,
      result: 'I cannot help with that.',
    });
    await tick();
    expect(errors).toEqual([
      'Claude could not answer (overloaded).',
      'The orchestrator stopped: I cannot help with that.',
    ]);
  });

  it('still reports an error result after an API error in the same turn', async () => {
    const { orchestrator, sessions, errors } = setup();
    orchestrator.send('hi');
    sessions[0].emit(apiError('server_error'));
    sessions[0].emit({
      type: 'result',
      subtype: 'error_during_execution',
      is_error: true,
    });
    await tick();
    expect(errors).toEqual([
      'Claude could not answer (server_error).',
      'The orchestrator stopped: error_during_execution',
    ]);
  });

  it('does not carry an API error over to a new session', async () => {
    const { orchestrator, sessions, errors } = setup();
    orchestrator.send('hi');
    sessions[0].emit(apiError('server_error'));
    await tick();
    sessions[0].close(); // the session ends before its result
    await tick();
    await tick();
    orchestrator.send('again');
    expect(sessions).toHaveLength(2);
    sessions[1].emit({
      type: 'result',
      subtype: 'success',
      is_error: true,
      result: 'Refused.',
    });
    await tick();
    expect(errors).toEqual([
      'Claude could not answer (server_error).',
      'The orchestrator stopped: Refused.',
    ]);
  });

  it('ignores an API error inside a subagent', async () => {
    const { orchestrator, sessions, errors, replies } = setup();
    orchestrator.send('hi');
    sessions[0].emit(apiError('overloaded', 'toolu_1'));
    await tick();
    expect(errors).toEqual([]);
    expect(replies).toEqual([]);
  });

  it('stays stopped when the early-started session would use an API key', async () => {
    const { orchestrator, sessions, errors } = setup();
    orchestrator.start();
    sessions[0].emit({ type: 'system', subtype: 'init', apiKeySource: 'user' });
    await tick();
    await tick();
    expect(sessions[0].closed).toBe(true);
    expect(errors).toHaveLength(1);

    let busyEvents = 0;
    orchestrator.on('busy', () => busyEvents++);
    orchestrator.send('hello');
    orchestrator.start();
    await orchestrator.interrupt();
    expect(sessions).toHaveLength(1);
    expect(sessions[0].prompt).toEqual([]); // nothing reached Claude
    expect(errors).toHaveLength(2);
    expect(errors[1]).toContain('paid API');
    expect(orchestrator.isBusy()).toBe(false);
    expect(busyEvents).toBe(0);
  });

  it('says it is stopped on every message after a refusal, never retrying', async () => {
    const { orchestrator, sessions, errors } = setup();
    orchestrator.send('hi');
    sessions[0].emit({
      type: 'system',
      subtype: 'init',
      apiKeySource: 'ANTHROPIC_API_KEY',
    });
    await tick();
    await tick();
    for (const text of ['one', 'two', 'three']) orchestrator.send(text);
    expect(sessions).toHaveLength(1);
    expect(errors.slice(1)).toHaveLength(3);
    expect(new Set(errors.slice(1)).size).toBe(1);
  });

  it('does not refuse a session using the subscription login', async () => {
    const { orchestrator, sessions, errors } = setup();
    orchestrator.start();
    sessions[0].emit({ type: 'system', subtype: 'init', apiKeySource: 'none' });
    await tick();
    orchestrator.send('hi');
    await tick();
    expect(errors).toEqual([]);
    expect(sessions).toHaveLength(1);
    expect(sessions[0].closed).toBe(false);
    expect(sessions[0].prompt).toHaveLength(1);
  });

  it('reports a failed new session after an earlier one was interrupted', async () => {
    const { orchestrator, sessions, errors } = setup();
    orchestrator.send('hi');
    await orchestrator.interrupt();
    sessions[0].close(); // ends before the interrupted turn's result
    await tick();
    await tick();
    orchestrator.send('again');
    sessions[1].emit({
      type: 'result',
      subtype: 'error_during_execution',
      is_error: true,
    });
    await tick();
    expect(errors).toEqual([
      'The orchestrator stopped: error_during_execution',
    ]);
  });
});

describe('Orchestrator, final review: the login is checked first', () => {
  it('sends nothing to a session whose login is not the Max plan', async () => {
    const { orchestrator, sessions, errors } = setup();
    orchestrator.start();
    sessions[0].account = { apiKeySource: 'ANTHROPIC_API_KEY' };
    orchestrator.send('hello');
    await tick();
    await tick();
    expect(sessions[0].prompt).toEqual([]);
    expect(sessions[0].closed).toBe(true);
    expect(errors.at(-1)).toContain('API key');
    expect(orchestrator.isBusy()).toBe(false);
    // The next message checks a new session again.
    orchestrator.send('hello again');
    await tick();
    expect(sessions).toHaveLength(2);
    expect(sessions[1].prompt).toHaveLength(1);
  });

  it('never starts while managed settings could bill a paid backend', () => {
    const { queryFn, sessions } = fakeQuery();
    const orchestrator = new Orchestrator(
      queryFn,
      server,
      'haiku',
      () => 'managed-settings.json sets "apiKeyHelper"',
    );
    const errors: string[] = [];
    orchestrator.on('failure', (text) => errors.push(text));
    orchestrator.send('hello');
    expect(sessions).toHaveLength(0);
    expect(errors[0]).toContain('apiKeyHelper');
  });
});
