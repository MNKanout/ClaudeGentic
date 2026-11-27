import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AgentManager } from './agentManager';
import {
  checkProjectFolder,
  codeViewRoot,
  commandToTarget,
  findProject,
  projectList,
  sendToTarget,
  targetAgent,
  userClaudeMd,
} from './projects';
import { fakeQuery, tick } from './testing';

const made: string[] = [];
function tempDir(prefix = 'vo-projects-'): string {
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), prefix)));
  made.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of made.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

describe('projectList', () => {
  it('names projects after their folder, adds the parent when two clash, and marks missing ones', () => {
    const root = tempDir();
    for (const dir of ['work/api', 'home/api', 'billing'])
      mkdirSync(path.join(root, dir), { recursive: true });
    const list = projectList([
      { path: path.join(root, 'work/api') },
      { path: path.join(root, 'home/api') },
      { path: path.join(root, 'billing') },
      { path: path.join(root, 'gone') },
    ]);
    expect(list.map((p) => p.name)).toEqual([
      'api (work)',
      'api (home)',
      'billing',
      'gone',
    ]);
    expect(list.map((p) => Boolean(p.missing))).toEqual([
      false,
      false,
      false,
      true,
    ]);
    expect(findProject(list, 'API (Home)')?.path).toBe(
      path.join(root, 'home/api'),
    );
  });
});

describe('checkProjectFolder', () => {
  it('refuses the home folder, a folder holding it, the app and Claude folders, and duplicates', () => {
    const home = tempDir('vo-home-');
    const appDir = path.join(home, '.claudegentic');
    for (const dir of ['dev/billing', '.claudegentic/claude', '.claude'])
      mkdirSync(path.join(home, dir), { recursive: true });
    const billing = path.join(home, 'dev/billing');
    symlinkSync(billing, path.join(home, 'billing-link'));

    expect(checkProjectFolder(billing, [], home, appDir)).toBeUndefined();
    expect(checkProjectFolder(home, [], home, appDir)).toContain(
      'holds your whole home folder',
    );
    expect(checkProjectFolder(path.dirname(home), [], home, appDir)).toContain(
      'holds your whole home folder',
    );
    expect(checkProjectFolder(appDir, [], home, appDir)).toContain(
      'Agents may not work in or around',
    );
    expect(
      checkProjectFolder(path.join(home, '.claude'), [], home, appDir),
    ).toContain('Agents may not work in or around');
    // Both chats folders, the new one and the one from before the rename.
    for (const chats of ['claudegentic', 'voice-orchestrator']) {
      const dir = path.join(home, '.claude', chats);
      mkdirSync(dir);
      expect(checkProjectFolder(dir, [], home, appDir)).toContain(
        'Agents may not work in or around ~/.claude',
      );
    }
    // The app's folder from before the rename, if it couldn't be moved.
    const oldApp = path.join(home, '.voice-orchestrator');
    mkdirSync(path.join(oldApp, 'claude'), { recursive: true });
    for (const dir of [oldApp, path.join(oldApp, 'claude')])
      expect(checkProjectFolder(dir, [], home, appDir)).toContain(
        'Agents may not work in or around ~/.voice-orchestrator',
      );
    expect(
      checkProjectFolder(path.join(home, 'nope'), [], home, appDir),
    ).toContain('does not exist');
    // The same folder again, also through a link.
    for (const again of [billing, path.join(home, 'billing-link')])
      expect(
        checkProjectFolder(again, [{ path: billing }], home, appDir),
      ).toContain('already a project');
  });
});

describe('codeViewRoot', () => {
  it('reads only a project the user added, by its exact name, and re-checks its folder', () => {
    const home = tempDir('vo-home-');
    const billing = path.join(home, 'billing');
    mkdirSync(billing);
    const list = [
      { name: 'billing', path: billing },
      { name: 'gone', path: path.join(home, 'gone'), missing: true },
      { name: 'home', path: home },
    ];
    expect(codeViewRoot(list, 'billing', home)).toBe(realpathSync(billing));
    for (const bad of ['Billing', 'gone', 'nope', 42, undefined, '../billing'])
      expect(() => codeViewRoot(list, bad, home)).toThrow('No such project');
    // A project whose folder became the home folder is refused.
    expect(() => codeViewRoot(list, 'home', home)).toThrow("can't be used");
  });
});

describe('sendToTarget', () => {
  function setup(max = 4) {
    const root = tempDir();
    mkdirSync(path.join(root, 'billing'));
    const projects = projectList([{ path: path.join(root, 'billing') }]);
    const { queryFn, sessions } = fakeQuery();
    const manager = new AgentManager(queryFn, {
      globalMode: 'manual',
      projectModes: {},
      rules: () => ({ deny: [], ask: [] }),
      billing: () => undefined,
      maxAgents: () => max,
    });
    return { root, projects, manager, sessions };
  }

  it('starts an agent in a picked project that has none, with the words as its task', async () => {
    const { root, projects, manager, sessions } = setup();
    expect(
      sendToTarget(manager, projects, { project: 'billing' }, 'fix the test'),
    ).toBe(true);
    await tick();
    expect(sessions).toHaveLength(1);
    expect(sessions[0].options.cwd).toBe(path.join(root, 'billing'));
    expect(sessions[0].prompt.map((m) => m.message.content)).toEqual([
      'fix the test',
    ]);
    manager.closeAll();
  });

  it("then talks to the project's latest running agent", async () => {
    const { projects, manager, sessions } = setup();
    sendToTarget(manager, projects, { project: 'billing' }, 'first');
    manager.start('billing', projects[0].path, 'second job', {
      newAgent: true,
    });
    expect(
      sendToTarget(manager, projects, { project: 'billing' }, 'and then?'),
    ).toBe(true);
    await tick();
    expect(sessions).toHaveLength(2);
    expect(sessions[1].prompt.map((m) => m.message.content)).toEqual([
      'second job',
      'and then?',
    ]);
    manager.closeAll();
  });

  it('says why when the agent limit is reached, and starts nothing', async () => {
    const { projects, manager, sessions } = setup(1);
    manager.start('billing', projects[0].path, 'busy', { newAgent: true });
    manager.stopAgent('billing');
    manager.start('billing', projects[0].path, 'busy again', {
      newAgent: true,
    });
    const other = manager.list().find((a) => a.status !== 'stopped')!;
    manager.stopAgent(other.id);
    // Fill the one slot with a working agent in another "project".
    manager.start('other', projects[0].path, 'working', { newAgent: true });
    const before = sessions.length;
    expect(
      sendToTarget(manager, projects, { project: 'billing' }, 'go'),
    ).toContain('limit is 1');
    expect(sessions).toHaveLength(before);
    manager.closeAll();
  });

  it("refuses a picked agent that has stopped, and a project that's gone", () => {
    const { projects, manager } = setup();
    manager.start('billing', projects[0].path, 'x');
    manager.stopAgent('billing');
    expect(
      sendToTarget(manager, projects, { agent: 'billing' }, 'hi'),
    ).toContain('has stopped');
    expect(sendToTarget(manager, [], { project: 'billing' }, 'hi')).toContain(
      'no longer a project',
    );
    manager.closeAll();
  });

  it('sends a spoken or typed "/..." as the user\'s words, never as a command', async () => {
    const { projects, manager, sessions } = setup();
    sendToTarget(manager, projects, { project: 'billing' }, '/compact');
    await tick();
    expect(sessions[0].prompt[0]).toMatchObject({
      message: { content: '/compact' },
      origin: { kind: 'human' },
      client_composed: true,
    });
    manager.closeAll();
  });
});

describe('commandToTarget', () => {
  function setup() {
    const { queryFn, sessions } = fakeQuery();
    const manager = new AgentManager(queryFn, {
      globalMode: 'manual',
      projectModes: {},
      rules: () => ({ deny: [], ask: [] }),
      billing: () => undefined,
    });
    return { manager, sessions };
  }
  const COMPACT = [
    { name: 'compact', description: '', argumentHint: '', builtin: true },
  ];
  const idle = (session: { emit(m: Record<string, unknown>): void }) =>
    session.emit({
      type: 'result',
      subtype: 'success',
      is_error: false,
      result: 'ok',
    });

  it("runs it in the picked project's lead, the same one the menu listed", async () => {
    const { manager, sessions } = setup();
    manager.start('billing', '/dev/billing', 'first');
    manager.start('billing', '/dev/billing', 'second', { newAgent: true });
    for (const s of sessions) s.commands = COMPACT;
    idle(sessions[0]);
    idle(sessions[1]);
    await tick();
    expect(targetAgent(manager, { project: 'billing' })?.id).toBe('billing#2');
    expect(
      commandToTarget(manager, { project: 'billing' }, 'compact', ''),
    ).toBe(true);
    expect(commandToTarget(manager, { agent: 'billing' }, 'compact', '')).toBe(
      true,
    );
    await tick();
    expect(sessions.map((s) => s.prompt.at(-1)!.message.content)).toEqual([
      '/compact',
      '/compact',
    ]);
    manager.closeAll();
  });

  it('never starts a lead with a command, and says why it did not run', async () => {
    const { manager, sessions } = setup();
    expect(
      commandToTarget(manager, { project: 'billing' }, 'compact', ''),
    ).toContain('Nothing runs in billing yet');
    expect(sessions).toHaveLength(0);
    manager.start('billing', '/dev/billing', 'first');
    sessions[0].commands = COMPACT;
    await tick();
    expect(
      commandToTarget(manager, { project: 'billing' }, 'compact', ''),
    ).toMatch(/still working/);
    idle(sessions[0]);
    await tick();
    expect(
      commandToTarget(manager, { project: 'billing' }, 'config', ''),
    ).toMatch(/no \/config/);
    manager.stopAgent('billing');
    expect(
      commandToTarget(manager, { agent: 'billing' }, 'compact', ''),
    ).toContain('has stopped');
    expect(commandToTarget(manager, undefined, 'compact', '')).toContain(
      'has stopped',
    );
    manager.closeAll();
  });
});

describe('userClaudeMd', () => {
  it("reads the user's global CLAUDE.md, if there is one", () => {
    const home = tempDir('vo-home-');
    expect(userClaudeMd(home)).toBeUndefined();
    mkdirSync(path.join(home, '.claude'));
    writeFileSync(
      path.join(home, '.claude', 'CLAUDE.md'),
      'Never commit to main.',
    );
    expect(userClaudeMd(home)).toBe('Never commit to main.');
  });
});
