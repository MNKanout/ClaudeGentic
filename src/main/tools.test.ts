import * as realSdk from '@anthropic-ai/claude-agent-sdk';
import { mkdir, mkdtemp, realpath, rm, symlink } from 'node:fs/promises';
import os, { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AgentManager } from './agentManager';
import type { Sdk } from './sdk';
import { fakeQuery } from './testing';
import {
  TOOL_NAMES,
  TOOL_SERVER,
  buildToolServer,
  createToolHandlers,
} from './tools';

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
    tools = createToolHandlers(manager, () => root);
  });

  afterEach(async () => {
    manager.closeAll();
    await rm(root, { recursive: true, force: true });
  });

  it('lists visible project folders', async () => {
    expect(await tools.listProjects()).toBe(
      `The workspace is ${root}. Agents can't reach anything outside it. Projects in it: billing, website\nFor a task across several projects, use project "." (the whole workspace, named "${path.basename(root)}"): one agent that can see every project.`,
    );
  });

  it('can be limited to some projects (automated tests)', async () => {
    const limited = createToolHandlers(manager, () => root, ['website']);
    expect(await limited.listProjects()).toBe(
      `The workspace is ${root}. Agents can't reach anything outside it. Projects in it: website`,
    );
    await expect(
      limited.startAgent({ project: 'billing', task: 'list files' }),
    ).rejects.toThrow('No project named "billing"');
    expect(sessions).toHaveLength(0);
  });

  it('starts one agent in the whole workspace for "." or its name', async () => {
    const whole = path.basename(root);
    const reply = await tools.startAgent({ project: '.', task: 'check all' });
    expect(reply).toContain(`Started an agent in ${whole}`);
    expect(sessions[0].options.cwd).toBe(await realpath(root));
    expect(manager.get(whole)).toBeDefined();

    // Its name reaches the same agent.
    expect(
      await tools.sendToAgent({
        project: whole.toUpperCase(),
        message: 'and?',
      }),
    ).toBe(`Sent to the ${whole} agent.`);
    expect(sessions).toHaveLength(1);
  });

  it('names the whole workspace apart from a project with the same name', async () => {
    await mkdir(path.join(root, path.basename(root)));
    const whole = `${path.basename(root)} (whole workspace)`;
    expect(await tools.listProjects()).toContain(`named "${whole}"`);
    await tools.startAgent({ project: '.', task: 'check all' });
    await tools.startAgent({ project: path.basename(root), task: 'one' });
    expect(sessions[0].options.cwd).toBe(await realpath(root));
    expect(sessions[1].options.cwd).toBe(
      await realpath(path.join(root, path.basename(root))),
    );
    expect(manager.get(whole)).toBeDefined();
  });

  it('never offers the whole workspace to automated tests', async () => {
    const limited = createToolHandlers(manager, () => root, ['website']);
    await expect(
      limited.startAgent({ project: '.', task: 'check all' }),
    ).rejects.toThrow('No project named "."');
    expect(sessions).toHaveLength(0);
  });

  it('refuses a workspace that holds the home folder', async () => {
    const home = createToolHandlers(manager, () => os.homedir());
    await expect(home.listProjects()).rejects.toThrow(
      'Pick another folder in Settings',
    );
    await expect(
      home.startAgent({ project: '.', task: 'look around' }),
    ).rejects.toThrow("can't be used");
    expect(sessions).toHaveLength(0);
  });

  it('follows a change of workspace at once', async () => {
    const other = await mkdtemp(path.join(tmpdir(), 'vo-other-'));
    await mkdir(path.join(other, 'docs'));
    let current = root;
    const moving = createToolHandlers(manager, () => current);
    current = other;
    expect(await moving.listProjects()).toContain(`The workspace is ${other}.`);
    await expect(
      moving.startAgent({ project: 'billing', task: 'x' }),
    ).rejects.toThrow('No project named "billing"');
    await rm(other, { recursive: true, force: true });
  });

  it('starts an agent in the matching folder, ignoring case', async () => {
    const reply = await tools.startAgent({
      project: 'Billing',
      task: 'list files',
    });

    expect(reply).toContain('Started an agent in billing');
    expect(reply).toContain('can only reach files in that folder');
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

  it('supports title and new_agent for parallel subagents, and addresses subagent IDs in send_to_agent and get_status', async () => {
    const first = await tools.startAgent({
      project: 'billing',
      task: 'Fix failing checkout test',
      title: 'Fix checkout test',
    });
    expect(first).toContain('Started an agent in billing');

    const second = await tools.startAgent({
      project: 'billing',
      task: 'Audit invoice PDF generator',
      title: 'Audit invoice PDF',
      new_agent: true,
    });
    expect(second).toContain('Started a new subagent billing#2 in billing');
    expect(sessions).toHaveLength(2);

    // Project name matching first subagent ID routes to 'billing', and 'billing#2' routes to subagent #2.
    expect(
      await tools.sendToAgent({ project: 'billing', message: 'update?' }),
    ).toBe('Sent to the billing agent.');

    // Specific subagent ID delivers directly.
    expect(
      await tools.sendToAgent({ project: 'billing#2', message: 'focus PDF' }),
    ).toBe('Sent to the billing#2 agent.');

    // When 'billing' is stopped while multiple newer subagents run, project name disambiguates.
    await tools.startAgent({
      project: 'billing',
      task: 'Third parallel task',
      new_agent: true,
    });
    manager.stopAgent('billing');
    expect(
      await tools.sendToAgent({ project: 'billing', message: 'status?' }),
    ).toContain(
      'Multiple agents are running in billing (billing#2, billing#3)',
    );

    const subStatus = await tools.getStatus({ project: 'billing#2' });
    expect(subStatus).toContain('billing#2 (billing):');
    expect(subStatus).toContain('Task: Audit invoice PDF');

    const projStatus = await tools.getStatus({ project: 'billing' });
    expect(projStatus).toContain('billing:');
    expect(projStatus).toContain('billing#2 (billing):');

    // When only billing#2 is running (billing and billing#3 stopped), send_to_agent('billing') routes unambiguously to billing#2.
    manager.stopAgent('billing#3');
    expect(
      await tools.sendToAgent({ project: 'billing', message: 'finish up' }),
    ).toBe('Sent to the billing#2 agent.');
  });

  it('start_agent reports the agent that took the task, and refuses to guess between several', async () => {
    await tools.startAgent({
      project: 'billing',
      task: 'one',
      new_agent: true,
    });
    expect(
      await tools.startAgent({
        project: 'billing',
        task: 'two',
        new_agent: true,
      }),
    ).toContain('Started a new subagent billing#2 in billing');
    manager.stopAgent('billing');
    // One running: the follow-up goes to it, and says which.
    expect(await tools.startAgent({ project: 'billing', task: 'more' })).toBe(
      'An agent was already running in billing (billing#2); sent it the task as a follow-up.',
    );
    await tools.startAgent({
      project: 'billing',
      task: 'three',
      new_agent: true,
    });
    // Two running: no new agent and no guess.
    await expect(
      tools.startAgent({ project: 'billing', task: 'which?' }),
    ).rejects.toThrow('billing has 2 agents running');
    expect(manager.list().map((a) => a.id)).toEqual([
      'billing',
      'billing#2',
      'billing#3',
    ]);
  });

  it('starts a stopped agent again only in a folder of the current workspace', async () => {
    await tools.startAgent({ project: 'billing', task: 'fix it' });
    manager.stopAgent('billing');
    await tools.restartAgent('billing');
    expect(manager.isRunning('billing')).toBe(true);
    expect(sessions.at(-1)!.options.cwd).toBe(
      await realpath(path.join(root, 'billing')),
    );

    // The workspace changed and has no billing folder: nothing starts.
    manager.stopAgent('billing');
    await rm(path.join(root, 'billing'), { recursive: true, force: true });
    await expect(tools.restartAgent('billing')).rejects.toThrow(
      'No project named "billing"',
    );
    expect(manager.isRunning('billing')).toBe(false);
  });

  it('blocks workspace escapes via traversal, hidden folders, or symlinks even with new_agent: true', async () => {
    const outside = await mkdtemp(path.join(tmpdir(), 'vo-secret-'));
    try {
      await symlink(outside, path.join(root, 'escape-link'));
      await expect(
        tools.startAgent({
          project: '../secret',
          task: 'read secrets',
          new_agent: true,
        }),
      ).rejects.toThrow(/No project named/);
      await expect(
        tools.startAgent({
          project: '.hidden',
          task: 'read hidden',
          new_agent: true,
        }),
      ).rejects.toThrow(/No project named/);
      await expect(
        tools.startAgent({
          project: 'escape-link',
          task: 'read outside',
          new_agent: true,
        }),
      ).rejects.toThrow(/No project named/);
      expect(sessions).toHaveLength(0);
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });
});

// The MCP server the orchestrator gets: its whole tool surface. Built with
// the real SDK, capturing the tool definitions it is given.
describe('orchestrator tool server', () => {
  type Tool = ReturnType<typeof realSdk.tool>;
  let root: string;
  let manager: AgentManager;
  let sessions: ReturnType<typeof fakeQuery>['sessions'];
  let server: ReturnType<typeof realSdk.createSdkMcpServer>;
  let tools: Tool[];

  const call = (name: string, args: Record<string, unknown> = {}) => {
    const found = tools.find((t) => t.name === name);
    if (!found) throw new Error(`no tool ${name}`);
    return (found.handler as (a: unknown, extra: unknown) => Promise<unknown>)(
      args,
      {},
    ) as Promise<{
      content: { type: string; text: string }[];
      isError?: boolean;
    }>;
  };

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'vo-projects-'));
    await mkdir(path.join(root, 'billing'));
    const fake = fakeQuery();
    sessions = fake.sessions;
    manager = new AgentManager(fake.queryFn);
    const sdk = {
      ...realSdk,
      createSdkMcpServer: (options) => {
        tools = (options.tools ?? []) as Tool[];
        return realSdk.createSdkMcpServer(options);
      },
    } as Sdk;
    server = buildToolServer(
      sdk,
      createToolHandlers(manager, () => root),
    );
  });

  afterEach(async () => {
    manager.closeAll();
    await rm(root, { recursive: true, force: true });
  });

  it('is the server the orchestrator allows, with exactly its four tools', () => {
    expect(server.type).toBe('sdk');
    expect(server.name).toBe(TOOL_SERVER);
    // The orchestrator's allowedTools are built from TOOL_NAMES.
    expect(tools.map((t) => t.name)).toEqual(TOOL_NAMES);
    expect(TOOL_NAMES).toEqual([
      'list_projects',
      'start_agent',
      'send_to_agent',
      'get_status',
    ]);
  });

  it('has no tool or argument that could approve a request or change a mode', () => {
    const risky = /mode|approv|permission|bypass|allow|deny|answer/i;
    for (const t of tools) {
      expect(t.name).not.toMatch(risky);
      for (const field of Object.keys(t.inputSchema)) {
        expect(field).not.toMatch(risky);
      }
    }
  });

  it('runs the handlers and returns their text', async () => {
    const listed = await call('list_projects');
    expect(listed.isError).toBeUndefined();
    expect(listed.content[0].text).toContain(`Projects in it: billing\n`);

    const started = await call('start_agent', {
      project: 'billing',
      task: 'list files',
    });
    expect(started.content[0].text).toContain('Started an agent in billing');
    expect(sessions).toHaveLength(1);

    const sent = await call('send_to_agent', {
      project: 'billing',
      message: 'and count them',
    });
    expect(sent.content[0].text).toBe('Sent to the billing agent.');

    const status = await call('get_status', { project: 'billing' });
    expect(status.content[0].text).toContain('billing:');
  });

  it("turns a handler's error into an error result for the model, not a throw", async () => {
    const result = await call('start_agent', {
      project: 'payroll',
      task: 'x',
    });
    expect(result.isError).toBe(true);
    expect(result.content).toEqual([
      {
        type: 'text',
        text: 'No project named "payroll". Known projects: billing.',
      },
    ]);
    expect(sessions).toHaveLength(0);
  });
});
