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
});
