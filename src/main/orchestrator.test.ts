import { afterEach, describe, expect, it, vi } from 'vitest';
import type { McpSdkServerConfigWithInstance } from '@anthropic-ai/claude-agent-sdk';
import type { ModelOption } from '../shared/types';
import type { QueryFn } from './agentManager';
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

// The session finishes answering its current message.
const answered = (session: { emit(m: Record<string, unknown>): void }) =>
  session.emit({
    type: 'result',
    subtype: 'success',
    is_error: false,
    result: '',
  });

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
    // Its own tool server only, never one from a file.
    expect(options.strictMcpConfig).toBe(true);
    expect(options.allowedTools).toEqual([
      'mcp__orchestrator__list_projects',
      'mcp__orchestrator__start_agent',
      'mcp__orchestrator__start_chat',
      'mcp__orchestrator__send_to_agent',
      'mcp__orchestrator__stop_agent',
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

  it("takes a lead's report as its own turn, never as the user's words", async () => {
    const { orchestrator, sessions } = setup();
    const contents = () =>
      sessions[0].prompt.map((m) => [m.message.content, m.origin]);
    orchestrator.send('hi');
    orchestrator.report(
      '[Report from Juniper, the lead of the project billing]\nDone.',
    );
    await tick();
    // The report waits until the user's turn is answered: they never share
    // a turn, so the tools always know which one they answer.
    expect(contents()).toEqual([['hi', { kind: 'human' }]]);
    expect(orchestrator.currentTurn()).toBe('user');
    answered(sessions[0]);
    await tick();
    expect(orchestrator.isBusy()).toBe(true);
    expect(orchestrator.currentTurn()).toBe('report');
    expect(contents().at(-1)).toEqual([
      '[Report from Juniper, the lead of the project billing]\nDone.',
      undefined,
    ]);
    // The user talks while the report is answered: their words wait too.
    orchestrator.send('yes, go ahead');
    orchestrator.report(
      '[Report from Beacon, the lead of the chat jobs]\nMore.',
    );
    await tick();
    expect(contents()).toHaveLength(2);
    expect(orchestrator.currentTurn()).toBe('report');
    answered(sessions[0]);
    await tick();
    expect(orchestrator.currentTurn()).toBe('user');
    expect(contents().at(-1)).toEqual(['yes, go ahead', { kind: 'human' }]);
    answered(sessions[0]);
    await tick();
    // The next report is answered as a report again, in a turn of its own:
    // one the user cut off is told from the one after it.
    const before = orchestrator.turnNumber();
    expect(orchestrator.currentTurn()).toBe('report');
    expect(contents()).toHaveLength(4);
    answered(sessions[0]);
    await tick();
    expect(orchestrator.turnNumber()).toBe(before);
    orchestrator.report(
      '[Report from Beacon, the lead of the chat jobs]\nAgain.',
    );
    expect(orchestrator.turnNumber()).toBe(before + 1);
    await tick();
    expect(contents()).toHaveLength(5);
    answered(sessions[0]);
    await tick();
    expect(orchestrator.isBusy()).toBe(false);
    expect(orchestrator.currentTurn()).toBeUndefined();
  });

  it('reuses one session for follow-up messages', async () => {
    const { orchestrator, sessions } = setup();
    orchestrator.send('one');
    orchestrator.send('two');
    await tick();
    // One message with Claude at a time: the second waits for the answer.
    expect(sessions[0].prompt.map((m) => m.message.content)).toEqual(['one']);
    answered(sessions[0]);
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

describe('Orchestrator model and effort controls', () => {
  it('emits normalized models from supportedModels() and passes initial effort', async () => {
    const base = fakeQuery();
    const queryFn: QueryFn = (params) => {
      const s = base.queryFn(params);
      s.supportedModels = async () => [
        {
          value: 'sonnet',
          displayName: 'Sonnet',
          supportsEffort: true,
          supportedEffortLevels: ['low', 'medium', 'high', 'max'],
        },
        {
          value: 'haiku',
          displayName: 'Haiku',
          supportsEffort: false,
        },
      ];
      return s;
    };

    const orchestrator = new Orchestrator(
      queryFn,
      server,
      'sonnet',
      () => undefined,
      undefined,
      'high',
    );
    const modelsEvents: ModelOption[][] = [];
    orchestrator.on('models', (m: ModelOption[]) => modelsEvents.push(m));

    orchestrator.start();
    await tick();
    await tick();

    expect(base.sessions[0].options.model).toBe('sonnet');
    expect(base.sessions[0].options.effort).toBe('high');
    expect(modelsEvents).toEqual([
      [
        {
          id: 'sonnet',
          name: 'Sonnet',
          efforts: ['low', 'medium', 'high', 'max'],
        },
        { id: 'haiku', name: 'Haiku', efforts: [] },
      ],
    ]);
    orchestrator.close();
  });

  it('live-switches model and effort and reverts on session RPC failure', async () => {
    const calls: string[] = [];
    let failSwitch = false;
    const base = fakeQuery();
    const queryFn: QueryFn = (params) => {
      const s = base.queryFn(params);
      s.setModel = async (model?: string) => {
        if (failSwitch) throw new Error('unsupported model');
        calls.push(`setModel:${model ?? 'default'}`);
      };
      s.applyFlagSettings = async ({ effortLevel }) => {
        calls.push(`flagEffort:${effortLevel ?? 'null'}`);
      };
      return s;
    };

    const orchestrator = new Orchestrator(
      queryFn,
      server,
      'haiku',
      () => undefined,
    );
    const changes: Array<{ model?: string; effort?: string }> = [];
    const errors: string[] = [];
    orchestrator.on('model-change', (c) => changes.push(c));
    orchestrator.on('failure', (e) => errors.push(e));

    orchestrator.start();
    await tick();

    await orchestrator.setModel('opus', 'xhigh');
    expect(orchestrator.getModel()).toBe('opus');
    expect(orchestrator.getEffort()).toBe('xhigh');
    expect(calls).toEqual(['setModel:opus', 'flagEffort:xhigh']);

    // Effort-only change preserves model without re-calling setModel.
    calls.length = 0;
    await orchestrator.setModel('opus', 'medium');
    expect(calls).toEqual(['flagEffort:medium']);

    // Failure reverts state and emits failure cleanly.
    failSwitch = true;
    await orchestrator.setModel('nope', 'max');
    expect(orchestrator.getModel()).toBe('opus');
    expect(orchestrator.getEffort()).toBe('medium');
    expect(errors.at(-1)).toContain('unsupported model');
    expect(changes.at(-1)).toEqual({ model: 'opus', effort: 'medium' });

    orchestrator.close();
  });

  it('handles missing session RPCs, clears model/effort with null, only passes effortLevel to applyFlagSettings, and ignores stale/failing supportedModels', async () => {
    const flagPayloads: Array<Record<string, unknown>> = [];
    const base = fakeQuery();
    let resolveModels: ((m: ModelOption[]) => void) | undefined;
    let callIndex = 0;

    const queryFn: QueryFn = (params) => {
      const idx = callIndex++;
      const s = base.queryFn(params);
      if (idx === 0) {
        // Session 0: slow supportedModels() that resolves after close().
        s.supportedModels = () =>
          new Promise((resolve) => {
            resolveModels = resolve;
          });
      } else if (idx === 1) {
        // Session 1: rejecting supportedModels() + applyFlagSettings recorder.
        s.supportedModels = async () => {
          throw new Error('models unsupported');
        };
        s.setModel = async () => {};
        s.applyFlagSettings = async (settings) => {
          flagPayloads.push(settings as Record<string, unknown>);
        };
      }
      // Session 2: omits setModel / setEffort / applyFlagSettings / supportedModels.
      return s;
    };

    const orchestrator = new Orchestrator(
      queryFn,
      server,
      'haiku',
      () => undefined,
    );
    const modelsEvents: ModelOption[][] = [];
    const errors: string[] = [];
    orchestrator.on('models', (m: ModelOption[]) => modelsEvents.push(m));
    orchestrator.on('failure', (e: string) => errors.push(e));

    // Before start(): updates model/effort and applies when started.
    await orchestrator.setModel('sonnet', 'medium');
    orchestrator.start();
    await tick();
    expect(base.sessions[0].options.model).toBe('sonnet');
    expect(base.sessions[0].options.effort).toBe('medium');

    // Close session 0 before supportedModels resolves -> stale result must be ignored.
    orchestrator.close();
    resolveModels?.([{ id: 'stale', name: 'Stale', efforts: [] }]);
    await tick();
    expect(modelsEvents).toEqual([]);

    // Session 1: rejecting supportedModels must not emit failure.
    orchestrator.start();
    await tick();
    await tick();
    expect(errors).toEqual([]);

    // Clearing effort sends ONLY { effortLevel: null } (never permissions).
    await orchestrator.setModel(undefined, null);
    expect(orchestrator.getModel()).toBeUndefined();
    expect(orchestrator.getEffort()).toBeUndefined();
    expect(flagPayloads).toEqual([{ effortLevel: null }]);
    expect(Object.keys(flagPayloads[0])).toEqual(['effortLevel']);

    // Session 2: missing optional methods never throws.
    orchestrator.close();
    orchestrator.start();
    await tick();
    await expect(
      orchestrator.setModel('opus', 'high'),
    ).resolves.toBeUndefined();
    expect(orchestrator.getModel()).toBe('opus');
    expect(orchestrator.getEffort()).toBe('high');

    orchestrator.close();
  });

  it('prevents out-of-order back-to-back setModel calls from overwriting newer effort on the live session', async () => {
    const applied: string[] = [];
    let releaseFirstSetModel!: () => void;
    let first = true;

    const base = fakeQuery();
    const queryFn: QueryFn = (params) => {
      const s = base.queryFn(params);
      s.setModel = async (model?: string) => {
        if (first) {
          first = false;
          await new Promise<void>((r) => {
            releaseFirstSetModel = r;
          });
        }
        applied.push(`model:${model ?? 'default'}`);
      };
      s.applyFlagSettings = async ({ effortLevel }) => {
        applied.push(`effort:${effortLevel ?? 'null'}`);
      };
      return s;
    };

    const orchestrator = new Orchestrator(
      queryFn,
      server,
      'haiku',
      () => undefined,
    );
    orchestrator.start();
    await tick();

    const p1 = orchestrator.setModel('opus', 'xhigh');
    const p2 = orchestrator.setModel('sonnet', 'low');
    await p2;
    releaseFirstSetModel();
    await p1;

    expect(orchestrator.getModel()).toBe('sonnet');
    expect(orchestrator.getEffort()).toBe('low');
    // The final state applied to the session must be sonnet + low, never xhigh afterwards.
    expect(applied.at(-1)).toBe('effort:low');

    orchestrator.close();
  });

  it('prepends live contextProvider snapshot to user turns in FIFO order', async () => {
    const { queryFn, sessions } = fakeQuery();
    let count = 0;
    const orchestrator = new Orchestrator(
      queryFn,
      server,
      'haiku',
      () => undefined,
      undefined,
      undefined,
      async () => {
        count++;
        if (count === 1) await tick();
        return `[Context: Workspace ~/dev; projects: billing, web; turn: ${count}]`;
      },
    );
    orchestrator.send('first');
    orchestrator.send('second');
    await tick();
    await tick();
    answered(sessions[0]);
    await tick();
    await tick();

    expect(sessions[0].prompt.map((m) => m.message.content)).toEqual([
      '[Context: Workspace ~/dev; projects: billing, web; turn: 1]\n\nfirst',
      '[Context: Workspace ~/dev; projects: billing, web; turn: 2]\n\nsecond',
    ]);
    expect(sessions[0].prompt[0].origin).toEqual({ kind: 'human' });
    orchestrator.close();
  });

  it('keeps sendChain alive and preserves ordering if contextProvider throws or returns empty', async () => {
    const { queryFn, sessions } = fakeQuery();
    let call = 0;
    const orchestrator = new Orchestrator(
      queryFn,
      server,
      'haiku',
      () => undefined,
      undefined,
      undefined,
      async () => {
        call++;
        if (call === 1) throw new Error('snapshot failed');
        if (call === 2) return '   ';
        return '[Context: ok]';
      },
    );
    orchestrator.send('first');
    orchestrator.send('second');
    orchestrator.send('third');
    for (let i = 0; i < 3; i++) {
      await tick();
      await tick();
      answered(sessions[0]);
    }
    await tick();

    expect(sessions[0].prompt.map((m) => m.message.content)).toEqual([
      'first',
      'second',
      '[Context: ok]\n\nthird',
    ]);
    orchestrator.close();
  });
});

describe('Orchestrator, slash commands at Home', () => {
  // The orchestrator's own session lists Claude Code's built-ins (probed:
  // the same rows as an agent's, without a project's or plugin's).
  const LIST = [
    {
      name: 'compact',
      description: 'Free up context',
      argumentHint: '',
      builtin: true,
    },
    {
      name: 'clear',
      description: 'Start over',
      argumentHint: '',
      builtin: true,
    },
    { name: 'context', description: 'Usage', argumentHint: '', builtin: true },
    { name: 'init', description: 'CLAUDE.md', argumentHint: '', builtin: true },
    { name: 'config', description: 'Set', argumentHint: '', builtin: true },
    {
      name: 'deep-research',
      description: 'Skill',
      argumentHint: '',
      builtin: true,
    },
  ];

  function withContext() {
    const { queryFn, sessions } = fakeQuery();
    const orchestrator = new Orchestrator(
      queryFn,
      server,
      'haiku',
      () => undefined,
      undefined,
      undefined,
      () => '[Context: projects: billing]',
    );
    const replies: string[] = [];
    const notices: string[] = [];
    const sentences: string[] = [];
    orchestrator.on('reply', (text) => replies.push(text));
    orchestrator.on('notice', (text) => notices.push(text));
    orchestrator.on('sentence', (text) => sentences.push(text));
    return { orchestrator, sessions, replies, notices, sentences };
  }

  it('offers only conversation commands, once its session listed them', async () => {
    const { orchestrator, sessions } = withContext();
    orchestrator.start();
    sessions[0].commands = LIST;
    expect(orchestrator.commands()).toBeUndefined();
    await tick();
    expect(orchestrator.commands()!.map((c) => c.name)).toEqual([
      'compact',
      'clear',
      'context',
    ]);
    orchestrator.close();
  });

  it('runs one as typed, without the context line, as the user', async () => {
    const { orchestrator, sessions, notices, sentences } = withContext();
    orchestrator.start();
    sessions[0].commands = LIST;
    await tick();
    orchestrator.command('compact', 'keep the projects');
    await tick();
    await tick();
    expect(sessions[0].prompt.at(-1)).toEqual({
      type: 'user',
      message: { role: 'user', content: '/compact keep the projects' },
      parent_tool_use_id: null,
      origin: { kind: 'human' },
    });
    expect(orchestrator.currentTurn()).toBe('user');
    // The compaction's text isn't read out; its boundary is a line at Home.
    sessions[0].emit({
      type: 'stream_event',
      parent_tool_use_id: null,
      event: { type: 'message_start' },
    });
    sessions[0].emit({
      type: 'stream_event',
      parent_tool_use_id: null,
      event: {
        type: 'content_block_delta',
        delta: { type: 'text_delta', text: 'A summary. Of it all. ' },
      },
    });
    sessions[0].emit({
      type: 'system',
      subtype: 'compact_boundary',
      compact_metadata: { trigger: 'manual', pre_tokens: 9 },
    });
    answered(sessions[0]);
    await tick();
    expect(sentences).toEqual([]);
    expect(notices).toEqual(['Compacted the conversation.']);
    expect(orchestrator.isBusy()).toBe(false);
    orchestrator.close();
  });

  it("shows /context's output and notes /clear", async () => {
    const { orchestrator, sessions, replies, notices } = withContext();
    orchestrator.start();
    sessions[0].commands = LIST;
    await tick();
    orchestrator.command('context', '');
    await tick();
    await tick();
    sessions[0].emit({
      type: 'assistant',
      parent_tool_use_id: null,
      message: { content: [{ type: 'text', text: '## Context Usage' }] },
    });
    answered(sessions[0]);
    orchestrator.command('clear', '');
    await tick();
    await tick();
    sessions[0].emit({ type: 'conversation_reset', trigger: 'clear' });
    answered(sessions[0]);
    await tick();
    expect(replies).toEqual(['## Context Usage']);
    expect(notices).toEqual(['Cleared the conversation.']);
    orchestrator.close();
  });

  it('refuses the rest, and sends nothing', async () => {
    const { orchestrator, sessions } = withContext();
    orchestrator.start();
    expect(() => orchestrator.command('compact', '')).toThrow(
      /aren't ready yet/,
    );
    sessions[0].commands = LIST;
    await tick();
    for (const name of ['init', 'config', 'deep-research', 'add-dir', 'proj'])
      expect(() => orchestrator.command(name, '')).toThrow();
    await tick();
    expect(sessions[0].prompt).toEqual([]);
    expect(orchestrator.isBusy()).toBe(false);
    orchestrator.close();
  });

  it('starts a session again for a command after the last one ended, and drops the old list', async () => {
    const { orchestrator, sessions } = withContext();
    let lists = 0;
    orchestrator.on('commands', () => lists++);
    // Before the first session, and after one ended (it failed): nothing
    // else would start one, so the command does.
    expect(() => orchestrator.command('compact', '')).toThrow(
      /Starting the orchestrator/,
    );
    expect(sessions).toHaveLength(1);
    sessions[0].commands = LIST;
    await tick();
    expect(orchestrator.commands()).toHaveLength(3);
    sessions[0].close();
    await tick();
    expect(orchestrator.commands()).toBeUndefined();
    expect(() => orchestrator.command('compact', '')).toThrow(
      /Starting the orchestrator/,
    );
    expect(sessions).toHaveLength(2);
    sessions[1].commands = LIST;
    await tick();
    orchestrator.command('compact', '');
    await tick();
    await tick();
    expect(sessions[1].prompt.at(-1)!.message.content).toBe('/compact');
    // Closing tells the window too.
    lists = 0;
    orchestrator.close();
    expect(lists).toBe(1);
    expect(orchestrator.commands()).toBeUndefined();
  });

  it('waits its turn behind a report, never sharing one', async () => {
    const { orchestrator, sessions } = withContext();
    orchestrator.start();
    sessions[0].commands = LIST;
    await tick();
    orchestrator.report(
      '[Report from Whirly, the lead of the project billing]\nDone.',
    );
    orchestrator.command('compact', '');
    await tick();
    await tick();
    expect(sessions[0].prompt).toHaveLength(1);
    expect(orchestrator.currentTurn()).toBe('report');
    answered(sessions[0]);
    await tick();
    await tick();
    expect(sessions[0].prompt.at(-1)!.message.content).toBe('/compact');
    orchestrator.close();
  });

  it("never runs the user's words, or a report, as a command", async () => {
    const { queryFn, sessions } = fakeQuery();
    // No context line: the text would come first.
    const orchestrator = new Orchestrator(
      queryFn,
      server,
      'haiku',
      () => undefined,
    );
    orchestrator.send('/clear');
    orchestrator.report('/config');
    await tick();
    answered(sessions[0]);
    await tick();
    await tick();
    expect(
      sessions[0].prompt.map((m) => [
        m.message.content,
        (m as { client_composed?: true }).client_composed,
      ]),
    ).toEqual([
      ['/clear', true],
      ['/config', true],
    ]);
    orchestrator.close();
  });
});

describe('Orchestrator in Local mode', () => {
  const LOCAL = { url: 'http://localhost:1234', model: 'qwen/qwen3.5-2b' };
  // What accountInfo() reported with the local variables
  // (scripts/local-model-probe.mjs).
  const PROBED = {
    apiProvider: 'firstParty',
    tokenSource: 'ANTHROPIC_AUTH_TOKEN',
  };
  function local() {
    const base = fakeQuery();
    const supportedModels = vi.fn(async () => [
      { value: 'sonnet', displayName: 'Sonnet' },
    ]);
    const queryFn: QueryFn = (params) => {
      const s = base.queryFn(params);
      s.supportedModels = supportedModels;
      return s;
    };
    const orchestrator = new Orchestrator(
      queryFn,
      server,
      'sonnet',
      () => undefined,
      undefined,
      'high',
      undefined,
      undefined,
      LOCAL,
    );
    const errors: string[] = [];
    const models: unknown[] = [];
    orchestrator.on('failure', (text) => errors.push(text));
    orchestrator.on('models', (m) => models.push(m));
    return {
      orchestrator,
      sessions: base.sessions,
      errors,
      models,
      supportedModels,
    };
  }

  afterEach(() => {
    delete process.env.ANTHROPIC_API_KEY;
  });

  it('runs on the local server with the dummy token, its model and no effort', async () => {
    process.env.ANTHROPIC_API_KEY = 'sk-should-not-leak';
    const { orchestrator, sessions, models, supportedModels } = local();
    orchestrator.start();
    sessions[0].account = PROBED;
    orchestrator.send('hello');
    await tick();
    await tick();
    const { options } = sessions[0];
    expect(options.model).toBe(LOCAL.model);
    expect(options.effort).toBeUndefined();
    // Named here: the local model is never asked to name the session.
    expect(options.title).toBe('Home');
    expect(options.env).toMatchObject({
      ANTHROPIC_BASE_URL: LOCAL.url,
      ANTHROPIC_AUTH_TOKEN: 'lmstudio',
      ANTHROPIC_DEFAULT_HAIKU_MODEL: LOCAL.model,
      CLAUDE_CODE_MAX_CONTEXT_TOKENS: '65536',
    });
    expect(options.env).not.toHaveProperty('ANTHROPIC_API_KEY');
    expect(sessions[0].prompt).toHaveLength(1);
    expect(orchestrator.getModel()).toBe(LOCAL.model);
    expect(orchestrator.getEffort()).toBeUndefined();
    // Claude Code's list is Claude's models: never shown in Local mode.
    expect(supportedModels).not.toHaveBeenCalled();
    expect(models).toEqual([]);
  });

  describe('with the browser', () => {
    const browser = {
      server: { type: 'sdk', name: 'browser' } as never,
      label: () => undefined,
    };
    const start = async (local: typeof LOCAL | undefined, on: boolean) => {
      const { queryFn, sessions } = fakeQuery();
      const made = vi.fn(() => (on ? browser : undefined));
      const orchestrator = new Orchestrator(
        queryFn,
        server,
        'sonnet',
        () => undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        local,
        made,
      );
      orchestrator.send('hello');
      await tick();
      return { options: sessions[0].options, made };
    };

    it('gets only read and screenshot, and a line about them, in Local mode', async () => {
      const { options } = await start(LOCAL, true);
      expect(Object.keys(options.mcpServers!)).toEqual([
        'orchestrator',
        'browser',
      ]);
      expect(options.allowedTools).toEqual([
        'mcp__orchestrator__list_projects',
        'mcp__orchestrator__start_agent',
        'mcp__orchestrator__start_chat',
        'mcp__orchestrator__send_to_agent',
        'mcp__orchestrator__stop_agent',
        'mcp__orchestrator__get_status',
        'mcp__browser__browser_read',
        'mcp__browser__browser_screenshot',
      ]);
      expect(options.systemPrompt).toContain('browser_read');
      expect(options.systemPrompt).not.toContain('browser_open');
      expect(options.strictMcpConfig).toBe(true);
      expect(options.tools).toEqual([]);
    });

    it('is left exactly as before without the extra, and on Claude', async () => {
      const off = await start(LOCAL, false);
      expect(Object.keys(off.options.mcpServers!)).toEqual(['orchestrator']);
      expect(off.options.systemPrompt).not.toContain('browser');
      const claude = await start(undefined, true);
      expect(claude.made).not.toHaveBeenCalled();
      expect(claude.options.mcpServers).toEqual({ orchestrator: server });
      expect(claude.options.allowedTools).toHaveLength(6);
      expect(claude.options.systemPrompt).not.toContain('browser');
    });
  });

  it('sends nothing when the session would reach the local server with the Max login', async () => {
    const { orchestrator, sessions, errors } = local();
    orchestrator.send('hello');
    // The fake's default: the Max login's own token.
    await tick();
    await tick();
    expect(sessions[0].prompt).toEqual([]);
    expect(sessions[0].closed).toBe(true);
    expect(errors.at(-1)).toContain('instead of the local token');
  });

  it('keeps its model: a Claude one would be sent to the local server', async () => {
    const { orchestrator, sessions } = local();
    orchestrator.start();
    sessions[0].account = PROBED;
    await tick();
    const setModel = vi.fn(async () => {});
    (sessions[0] as unknown as { setModel: typeof setModel }).setModel =
      setModel;
    await orchestrator.setModel('opus', 'high');
    expect(setModel).not.toHaveBeenCalled();
    expect(orchestrator.getModel()).toBe(LOCAL.model);
    expect(orchestrator.getEffort()).toBeUndefined();
  });

  it('asks no plan limits of a local session', async () => {
    const { orchestrator, sessions } = local();
    const refresh = vi.fn(async () => {});
    orchestrator.useLimits({ refresh } as never);
    orchestrator.start();
    sessions[0].account = PROBED;
    orchestrator.send('hello');
    await tick();
    sessions[0].emit({ type: 'rate_limit_event' } as never);
    answered(sessions[0]);
    await tick();
    await tick();
    expect(refresh).not.toHaveBeenCalled();
  });
});
