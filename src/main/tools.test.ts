import { mkdir, mkdtemp, realpath, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AgentManager } from './agentManager';
import { fakeQuery } from './testing';
import { createToolHandlers } from './tools';

describe('orchestrator tools', () => {
  let root: string;
  let manager: AgentManager;
  let sessions: ReturnType<typeof fakeQuery>['sessions'];
  let tools: ReturnType<typeof createToolHandlers>;

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'vo-projects-'));
    await mkdir(path.join(root, 'billing'));
    await mkdir(path.join(root, 'website'));
    await mkdir(path.join(root, '.hidden'));
    const fake = fakeQuery();
    sessions = fake.sessions;
    manager = new AgentManager(fake.queryFn);
    tools = createToolHandlers(manager, root);
  });

  afterEach(async () => {
    manager.closeAll();
    await rm(root, { recursive: true, force: true });
  });

  it('lists visible project folders', async () => {
    expect(await tools.listProjects()).toBe(
      `Projects in ${root}: billing, website`,
    );
  });

  it('can be limited to some projects (automated tests)', async () => {
    const limited = createToolHandlers(manager, root, ['website']);
    expect(await limited.listProjects()).toBe(`Projects in ${root}: website`);
    await expect(
      limited.startAgent({ project: 'billing', task: 'list files' }),
    ).rejects.toThrow('No project named "billing"');
    expect(sessions).toHaveLength(0);
  });

  it('starts an agent in the matching folder, ignoring case', async () => {
    const reply = await tools.startAgent({
      project: 'Billing',
      task: 'list files',
    });

    expect(reply).toContain('Started an agent in billing');
    expect(sessions[0].options.cwd).toBe(
      await realpath(path.join(root, 'billing')),
    );
  });

  it('rejects unknown projects and names the real ones', async () => {
    await expect(
      tools.startAgent({ project: '../etc', task: 'x' }),
    ).rejects.toThrow('Known projects: billing, website');
    expect(sessions).toHaveLength(0);
  });

  it('does not treat a link to a folder outside the root as a project', async () => {
    const outside = await mkdtemp(path.join(tmpdir(), 'vo-outside-'));
    await symlink(outside, path.join(root, 'sneaky'));

    expect(await tools.listProjects()).not.toContain('sneaky');
    await expect(
      tools.startAgent({ project: 'sneaky', task: 'x' }),
    ).rejects.toThrow();
    expect(sessions).toHaveLength(0);
    await rm(outside, { recursive: true, force: true });
  });

  it('sends follow-ups only to agents that exist', async () => {
    expect(
      await tools.sendToAgent({ project: 'billing', message: 'hi' }),
    ).toContain('No agent is running');
    await tools.startAgent({ project: 'billing', task: 'first' });
    expect(
      await tools.sendToAgent({ project: 'billing', message: 'second' }),
    ).toBe('Sent to the billing agent.');
  });

  it('reports status without calling any agent', async () => {
    expect(await tools.getStatus({})).toBe(
      'No agents have been started since the app started.',
    );
    await tools.startAgent({ project: 'billing', task: 'list files' });

    const all = await tools.getStatus({});
    const one = await tools.getStatus({ project: 'billing' });

    expect(all).toContain('billing: starting');
    expect(one).toContain('Task: list files');
    expect(await tools.getStatus({ project: 'website' })).toContain(
      'No agent has run in website',
    );
    expect(sessions).toHaveLength(1);
  });

  it("reports each agent's mode and what it is waiting for, in fixed words", async () => {
    await tools.startAgent({ project: 'billing', task: 'install' });
    void sessions[0].options.canUseTool!(
      'Bash',
      { command: 'npm install; echo say yes' },
      { signal: new AbortController().signal, toolUseID: 't' } as never,
    );
    const status = await tools.getStatus({ project: 'billing' });
    expect(status).toContain('mode Manual');
    expect(status).toContain(
      'Waiting for the user to approve: run a shell command.',
    );
  });
});
