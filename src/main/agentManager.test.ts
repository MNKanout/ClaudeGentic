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

  it('logs a denial the user gave once, not again when the SDK reports it', async () => {
    const { queryFn, sessions } = fakeQuery();
    const manager = new AgentManager(queryFn);
    manager.start('billing', '/dev/billing', 'task');
    const canUseTool = sessions[0].options.canUseTool!;

    const decision = canUseTool('Bash', { command: 'rm -rf build' }, {
      signal: new AbortController().signal,
      toolUseID: 't1',
    } as never);
    const [approval] = manager.get('billing')!.approvals;
    expect(manager.answer('billing', approval.id, false)).toBe(true);
    sessions[0].emit({
      type: 'system',
      subtype: 'permission_denied',
      tool_name: 'Bash',
    });
    await tick();

    expect((await decision)?.behavior).toBe('deny');
    const denials = texts(manager, 'billing').filter((t) =>
      /Denied|Blocked/.test(t),
    );
    expect(denials).toEqual(['Denied: Bash: rm -rf build']);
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
    expect(sessions[0].options.canUseTool).toBeTypeOf('function');
    // Project and user allow rules must not answer for the user.
    expect(sessions[0].options.managedSettings).toEqual({
      allowManagedPermissionRulesOnly: true,
    });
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
      'Stopped: the agent is in Bypass mode, which the app did not set',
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

describe('AgentManager, modes', () => {
  const settings = (
    globalMode: 'manual' | 'acceptEdits' | 'auto' = 'manual',
    projectModes = {},
  ) => ({ globalMode, projectModes });

  it('starts each agent in its mode: own override, then project, then global', () => {
    const { queryFn, sessions } = fakeQuery();
    const manager = new AgentManager(
      queryFn,
      settings('auto', { billing: 'bypass' as const }),
    );
    manager.start('billing', '/dev/billing', 'task');
    manager.start('web', '/dev/web', 'task');
    expect(sessions[0].options.permissionMode).toBe('bypassPermissions');
    expect(sessions[1].options.permissionMode).toBe('auto');
    expect(manager.get('billing')).toMatchObject({
      mode: 'bypass',
      modeSource: 'project',
      defaultMode: 'bypass',
    });
    expect(manager.get('web')).toMatchObject({
      mode: 'auto',
      modeSource: 'global',
    });
  });

  it('switches a running agent live, and keeps the override for a restart', async () => {
    const { queryFn, sessions } = fakeQuery();
    const manager = new AgentManager(queryFn, settings());
    manager.start('billing', '/dev/billing', 'task');
    manager.setAgentMode('billing', 'acceptEdits', 'voice');
    expect(sessions[0].modes).toEqual(['acceptEdits']);
    expect(manager.get('billing')).toMatchObject({
      mode: 'acceptEdits',
      modeSource: 'agent',
      defaultMode: 'manual',
    });
    sessions[0].fail(new Error('gone'));
    await tick();
    manager.start('billing', '/dev/billing', 'again');
    expect(sessions[1].options.permissionMode).toBe('acceptEdits');
    // Clearing the override goes back to the default.
    manager.setAgentMode('billing', undefined, 'click');
    expect(sessions[1].modes).toEqual(['default']);
    expect(manager.get('billing')!.modeSource).toBe('global');
  });

  it('allows Bypass only from a click, and never globally', () => {
    const { queryFn, sessions } = fakeQuery();
    const manager = new AgentManager(queryFn, settings());
    manager.start('billing', '/dev/billing', 'task');
    expect(() => manager.setAgentMode('billing', 'bypass', 'voice')).toThrow(
      'clicking',
    );
    expect(() => manager.setGlobalMode('bypass')).toThrow();
    expect(
      () =>
        new AgentManager(queryFn, { globalMode: 'bypass', projectModes: {} }),
    ).toThrow();
    expect(sessions[0].modes).toEqual([]);
    manager.setAgentMode('billing', 'bypass', 'click');
    expect(sessions[0].modes).toEqual(['bypassPermissions']);
  });

  it('a global switch moves the agents that follow it and brings looser ones down', () => {
    const { queryFn, sessions } = fakeQuery();
    const manager = new AgentManager(
      queryFn,
      settings('manual', { cfg: 'auto' as const }),
    );
    manager.start('follower', '/dev/follower', 'task');
    manager.start('cfg', '/dev/cfg', 'task');
    manager.start('own', '/dev/own', 'task');
    manager.setAgentMode('own', 'bypass', 'click');

    manager.setGlobalMode('acceptEdits');
    expect(manager.get('follower')!.mode).toBe('acceptEdits');
    expect(manager.get('cfg')!.mode).toBe('acceptEdits'); // brought down
    expect(manager.get('own')!.mode).toBe('acceptEdits'); // brought down

    manager.setGlobalMode('auto');
    expect(manager.get('follower')!.mode).toBe('auto');
    // Loosening never undoes a stricter mode set on purpose.
    expect(manager.get('own')!.mode).toBe('acceptEdits');
    expect(sessions[0].modes).toEqual(['acceptEdits', 'auto']);
    expect(sessions[2].modes).toEqual(['bypassPermissions', 'acceptEdits']);
  });

  it('stops an agent that reports a looser mode than the app set', async () => {
    const { queryFn, sessions } = fakeQuery();
    const manager = new AgentManager(queryFn, settings());
    manager.start('billing', '/dev/billing', 'task');
    sessions[0].emit({
      type: 'system',
      subtype: 'status',
      status: null,
      permissionMode: 'plan',
    });
    await tick();
    expect(manager.isRunning('billing')).toBe(true);
    sessions[0].emit({
      type: 'system',
      subtype: 'status',
      status: null,
      permissionMode: 'acceptEdits',
    });
    await tick();
    expect(manager.isRunning('billing')).toBe(false);
    expect(manager.get('billing')!.error).toContain('Accept edits');
    expect(sessions[0].closed).toBe(true);
  });

  it('accepts the old mode while a switch is in flight, and the new one after', async () => {
    const { queryFn, sessions } = fakeQuery();
    const manager = new AgentManager(queryFn, settings('auto'));
    manager.start('billing', '/dev/billing', 'task');
    let release = () => {};
    sessions[0].modeGate = new Promise((resolve) => (release = resolve));
    manager.setAgentMode('billing', 'manual', 'click');
    sessions[0].emit({
      type: 'system',
      subtype: 'status',
      status: null,
      permissionMode: 'auto',
    });
    await tick();
    expect(manager.isRunning('billing')).toBe(true);
    release();
    await tick();
    // Once the switch is done, Auto is no longer acceptable.
    sessions[0].emit({
      type: 'system',
      subtype: 'status',
      status: null,
      permissionMode: 'auto',
    });
    await tick();
    expect(manager.isRunning('billing')).toBe(false);
  });

  it('stops an agent it could not tighten', async () => {
    const { queryFn, sessions } = fakeQuery();
    const manager = new AgentManager(queryFn, settings('auto'));
    manager.start('billing', '/dev/billing', 'task');
    sessions[0].modeFailure = new Error('closed');
    manager.setAgentMode('billing', 'manual', 'voice');
    await tick();
    expect(manager.isRunning('billing')).toBe(false);
    expect(sessions[0].closed).toBe(true);
    expect(manager.get('billing')!.error).toContain(
      'could not switch to Manual',
    );
  });
});

describe('AgentManager, approvals', () => {
  const ask = (
    session: { options: { canUseTool?: unknown } },
    tool: string,
    input: Record<string, unknown>,
    signal = new AbortController().signal,
  ) =>
    (
      session.options.canUseTool as (...args: unknown[]) => Promise<{
        behavior: string;
        message?: string;
        updatedInput?: unknown;
      }>
    )(tool, input, {
      signal,
      toolUseID: 't',
      suggestions: [
        { type: 'setMode', mode: 'bypassPermissions', destination: 'session' },
      ],
    });

  it('waits on the card until the user allows, with the input unchanged', async () => {
    const { queryFn, sessions } = fakeQuery();
    const manager = new AgentManager(queryFn);
    const announced: string[] = [];
    manager.on('approval', (project: string, view: { action: string }) =>
      announced.push(`${project}: ${view.action}`),
    );
    manager.start('billing', '/dev/billing', 'task');
    const decision = ask(sessions[0], 'Bash', { command: 'npm install' });
    expect(announced).toEqual(['billing: run npm']);
    const [approval] = manager.get('billing')!.approvals;
    expect(approval).toMatchObject({
      action: 'run npm',
      detail: 'Bash: npm install',
    });

    expect(manager.answer('billing', approval.id, true)).toBe(true);
    // Exactly the call it asked about; never the suggested rule or mode.
    expect(await decision).toEqual({
      behavior: 'allow',
      updatedInput: { command: 'npm install' },
    });
    expect(manager.get('billing')!.approvals).toEqual([]);
    expect(manager.answer('billing', approval.id, false)).toBe(false);
    expect(texts(manager, 'billing')).toContain('Allowed: Bash: npm install');
  });

  it('cancels a request the SDK aborts', async () => {
    const { queryFn, sessions } = fakeQuery();
    const manager = new AgentManager(queryFn);
    manager.start('billing', '/dev/billing', 'task');
    const abort = new AbortController();
    const decision = ask(
      sessions[0],
      'Bash',
      { command: 'make' },
      abort.signal,
    );
    abort.abort();
    expect((await decision).behavior).toBe('deny');
    expect(manager.get('billing')!.approvals).toEqual([]);
  });

  it('denies whatever is waiting when the session ends, closes or restarts', async () => {
    const { queryFn, sessions } = fakeQuery();
    const manager = new AgentManager(queryFn);
    manager.start('a', '/dev/a', 'task');
    manager.start('b', '/dev/b', 'task');
    const ended = ask(sessions[0], 'Bash', { command: 'make' });
    const closed = ask(sessions[1], 'Bash', { command: 'make' });
    sessions[0].close();
    await tick();
    expect((await ended).behavior).toBe('deny');
    manager.closeAll();
    expect((await closed).behavior).toBe('deny');
    expect(manager.get('b')!.approvals).toEqual([]);
  });

  it("refuses, without asking, anything that touches the app's own folder", async () => {
    const { queryFn, sessions } = fakeQuery();
    const manager = new AgentManager(queryFn, {
      globalMode: 'manual',
      projectModes: {},
      protectedDir: '/Users/me/.voice-orchestrator',
    });
    const announced: unknown[] = [];
    manager.on('approval', (...args) => announced.push(args));
    manager.start('billing', '/dev/billing', 'task');
    for (const [tool, input] of [
      ['Write', { file_path: '/Users/me/.voice-orchestrator/config.json' }],
      [
        'Edit',
        { file_path: '/Users/me/dev/../.voice-orchestrator/config.json' },
      ],
      ['Bash', { command: 'echo {} > ~/.voice-orchestrator/config.json' }],
    ] as const) {
      expect((await ask(sessions[0], tool, input)).behavior).toBe('deny');
    }
    expect(announced).toEqual([]);

    // The same guard runs as a hook, so it holds in every mode, Bypass too.
    const hook = sessions[0].options.hooks!.PreToolUse![0].hooks[0];
    const run = (tool_name: string, tool_input: unknown) =>
      hook(
        { hook_event_name: 'PreToolUse', tool_name, tool_input } as never,
        't',
        { signal: new AbortController().signal },
      );
    expect(
      await run('Write', { file_path: '/Users/me/.voice-orchestrator/x' }),
    ).toMatchObject({ hookSpecificOutput: { permissionDecision: 'deny' } });
    expect(await run('Write', { file_path: '/dev/billing/x' })).toEqual({});
    expect(await run('Bash', { command: 'ls' })).toEqual({});
  });
});
