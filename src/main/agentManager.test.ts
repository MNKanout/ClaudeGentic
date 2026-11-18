import { afterEach, describe, expect, it } from 'vitest';
import { AgentManager } from './agentManager';
import { fakeQuery, tick } from './testing';

const texts = (manager: AgentManager, project: string) =>
  manager.get(project)!.activity.map((entry) => entry.text);

describe('AgentManager', () => {
  afterEach(() => {
    delete process.env.ANTHROPIC_API_KEY;
  });

  it('starts a session in the project folder with a clean environment', async () => {
    process.env.ANTHROPIC_API_KEY = 'sk-should-not-leak';
    const { queryFn, sessions } = fakeQuery();
    const manager = new AgentManager(queryFn);

    expect(
      manager.start('billing', '/home/dev/billing', 'list the files'),
    ).toBe('started');
    await tick();

    const session = sessions[0];
    expect(session.options.cwd).toBe('/home/dev/billing');
    expect(session.options.env).not.toHaveProperty('ANTHROPIC_API_KEY');
    expect(session.options.model).toBeUndefined();
    expect(session.prompt[0].message.content).toBe('list the files');
    expect(session.prompt[0].origin).toBeUndefined();
    expect(manager.get('billing')!.status).toBe('starting');
    expect(texts(manager, 'billing')).toEqual(['Task: list the files']);
  });

  it('builds status and activity from the message stream', async () => {
    const { queryFn, sessions } = fakeQuery();
    const manager = new AgentManager(queryFn);
    manager.start('billing', '/dev/billing', 'list the files');
    const session = sessions[0];

    session.emit({ type: 'system', subtype: 'init', apiKeySource: 'none' });
    await tick();
    expect(manager.get('billing')!.status).toBe('working');

    session.emit({
      type: 'assistant',
      parent_tool_use_id: null,
      message: {
        content: [
          { type: 'text', text: 'Looking at the folder.' },
          { type: 'tool_use', name: 'Bash', input: { command: 'ls -la' } },
        ],
      },
    });
    session.emit({
      type: 'assistant',
      parent_tool_use_id: null,
      message: { content: [{ type: 'text', text: 'Three files.' }] },
    });
    session.emit({
      type: 'result',
      subtype: 'success',
      is_error: false,
      result: 'Three files.',
    });
    await tick();

    const view = manager.get('billing')!;
    expect(view.status).toBe('idle');
    expect(view.lastResult).toBe('Three files.');
    expect(texts(manager, 'billing')).toEqual([
      'Task: list the files',
      'Looking at the folder.',
      'Bash: ls -la',
      'Finished: Three files.',
    ]);
  });

  it('turns a second start on a running agent into a follow-up', async () => {
    const { queryFn, sessions } = fakeQuery();
    const manager = new AgentManager(queryFn);
    manager.start('billing', '/dev/billing', 'first task');

    expect(manager.start('billing', '/dev/billing', 'second task')).toBe(
      'sent',
    );
    await tick();

    expect(sessions).toHaveLength(1);
    expect(sessions[0].prompt.map((m) => m.message.content)).toEqual([
      'first task',
      'second task',
    ]);
    expect(manager.get('billing')!.status).toBe('working');
  });

  it('marks the agent as errored when the session throws', async () => {
    const { queryFn, sessions } = fakeQuery();
    const manager = new AgentManager(queryFn);
    manager.start('billing', '/dev/billing', 'task');

    sessions[0].fail(new Error('OAuth session expired'));
    await tick();

    expect(manager.get('billing')!.status).toBe('error');
    expect(manager.get('billing')!.error).toBe('OAuth session expired');
  });

  it('marks the agent as errored on an error result', async () => {
    const { queryFn, sessions } = fakeQuery();
    const manager = new AgentManager(queryFn);
    manager.start('billing', '/dev/billing', 'task');

    sessions[0].emit({
      type: 'result',
      subtype: 'error_max_turns',
      is_error: true,
    });
    await tick();

    expect(manager.get('billing')!.status).toBe('error');
    expect(manager.get('billing')!.error).toContain('error_max_turns');
  });

  it('denies tool calls that need approval and logs them once', async () => {
    const { queryFn, sessions } = fakeQuery();
    const manager = new AgentManager(queryFn);
    manager.start('billing', '/dev/billing', 'task');
    const canUseTool = sessions[0].options.canUseTool!;

    const decision = await canUseTool('Bash', { command: 'rm -rf build' }, {
      signal: new AbortController().signal,
      toolUseID: 't1',
    } as never);
    sessions[0].emit({
      type: 'system',
      subtype: 'permission_denied',
      tool_name: 'Bash',
    });
    await tick();

    expect(decision?.behavior).toBe('deny');
    const denials = texts(manager, 'billing').filter((t) =>
      /Not allowed|Blocked/.test(t),
    );
    expect(denials).toEqual([
      'Not allowed (needs approval): Bash: rm -rf build',
    ]);
  });

  it('restarts an errored agent with a new session', async () => {
    const { queryFn, sessions } = fakeQuery();
    const manager = new AgentManager(queryFn);
    manager.start('billing', '/dev/billing', 'task');
    sessions[0].fail(new Error('boom'));
    await tick();

    expect(manager.start('billing', '/dev/billing', 'try again')).toBe(
      'started',
    );
    expect(sessions).toHaveLength(2);
    expect(sessions[0].closed).toBe(true);
  });

  it('closes every session on closeAll', () => {
    const { queryFn, sessions } = fakeQuery();
    const manager = new AgentManager(queryFn);
    manager.start('a', '/dev/a', 'task');
    manager.start('b', '/dev/b', 'task');

    manager.closeAll();

    expect(sessions.every((s) => s.closed)).toBe(true);
  });

  it('stops an agent whose session would use an API key', async () => {
    const { queryFn, sessions } = fakeQuery();
    const manager = new AgentManager(queryFn);
    manager.start('billing', '/dev/billing', 'task');

    sessions[0].emit({
      type: 'system',
      subtype: 'init',
      apiKeySource: 'ANTHROPIC_API_KEY',
    });
    await tick();

    expect(sessions[0].closed).toBe(true);
    expect(manager.get('billing')!.status).toBe('error');
    expect(manager.get('billing')!.error).toContain('API key');
  });

  it('marks the agent as errored when the session cannot start', () => {
    const manager = new AgentManager(() => {
      throw new Error('Native CLI binary not found');
    });

    expect(() => manager.start('billing', '/dev/billing', 'task')).toThrow(
      'Native CLI binary not found',
    );
    expect(manager.get('billing')!.status).toBe('error');
    expect(manager.isRunning('billing')).toBe(false);
  });

  it('refuses follow-ups to an agent that has stopped', async () => {
    const { queryFn, sessions } = fakeQuery();
    const manager = new AgentManager(queryFn);
    manager.start('billing', '/dev/billing', 'task');
    sessions[0].close();
    await tick();

    expect(manager.get('billing')!.status).toBe('stopped');
    expect(() => manager.send('billing', 'more')).toThrow(
      'No agent is running',
    );
    expect(manager.get('billing')!.status).toBe('stopped');
  });
});

describe('AgentManager, permission mode', () => {
  it('asks for Manual (default) mode explicitly, never Bypass', () => {
    const { queryFn, sessions } = fakeQuery();
    const manager = new AgentManager(queryFn);
    manager.start('billing', '/dev/billing', 'task');

    expect(sessions[0].options.permissionMode).toBe('default');
    expect(sessions[0].options.allowDangerouslySkipPermissions).toBeUndefined();
    expect(sessions[0].options.canUseTool).toBeTypeOf('function');
  });

  it('stops an agent whose session still starts in Bypass mode', async () => {
    const { queryFn, sessions } = fakeQuery();
    const manager = new AgentManager(queryFn);
    let changes = 0;
    manager.on('change', () => changes++);
    manager.start('billing', '/dev/billing', 'task');
    await tick();
    expect(sessions[0].prompt).toHaveLength(1);

    sessions[0].emit({
      type: 'system',
      subtype: 'init',
      apiKeySource: 'none',
      permissionMode: 'bypassPermissions',
    });
    await tick();
    await tick();

    const view = manager.get('billing')!;
    expect(sessions[0].closed).toBe(true);
    expect(view.status).toBe('error'); // not overwritten by 'stopped'
    expect(view.error).toContain('Bypass');
    expect(view.activity.at(-1)!.text).toContain(
      'Stopped: the agent started in Bypass mode',
    );
    expect(changes).toBeGreaterThan(0);
    expect(manager.isRunning('billing')).toBe(false);
    // Its prompt queue is closed too: nothing more reaches that session.
    expect(() => manager.send('billing', 'carry on')).toThrow(
      'No agent is running',
    );
    await tick();
    expect(sessions[0].prompt).toHaveLength(1);
  });

  it('names the API key, not Bypass, when a session would do both', async () => {
    const { queryFn, sessions } = fakeQuery();
    const manager = new AgentManager(queryFn);
    manager.start('billing', '/dev/billing', 'task');
    sessions[0].emit({
      type: 'system',
      subtype: 'init',
      apiKeySource: 'user',
      permissionMode: 'bypassPermissions',
    });
    await tick();

    expect(sessions[0].closed).toBe(true);
    expect(manager.get('billing')!.error).toContain('API key');
    expect(manager.get('billing')!.error).not.toContain('Bypass');
  });

  it.each(['default', 'plan', 'dontAsk'])(
    'lets a session that reports %s mode carry on',
    async (mode) => {
      const { queryFn, sessions } = fakeQuery();
      const manager = new AgentManager(queryFn);
      manager.start('billing', '/dev/billing', 'task');
      sessions[0].emit({
        type: 'system',
        subtype: 'init',
        apiKeySource: 'none',
        permissionMode: mode,
      });
      await tick();

      expect(sessions[0].closed).toBe(false);
      expect(manager.get('billing')!.status).toBe('working');
    },
  );

  it('starts a stopped Bypass agent again in Manual mode, in a new session', async () => {
    const { queryFn, sessions } = fakeQuery();
    const manager = new AgentManager(queryFn);
    manager.start('billing', '/dev/billing', 'task');
    sessions[0].emit({
      type: 'system',
      subtype: 'init',
      apiKeySource: 'none',
      permissionMode: 'bypassPermissions',
    });
    await tick();

    expect(manager.start('billing', '/dev/billing', 'try again')).toBe(
      'started',
    );
    expect(sessions).toHaveLength(2);
    expect(sessions[1].options.permissionMode).toBe('default');
    expect(manager.get('billing')!.status).toBe('starting');
    expect(manager.get('billing')!.error).toBeUndefined();
  });
});
