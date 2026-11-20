import * as realSdk from '@anthropic-ai/claude-agent-sdk';
import { mkdir, mkdtemp, realpath, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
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
    server = buildToolServer(sdk, createToolHandlers(manager, root));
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
    expect(listed.content[0].text).toBe(`Projects in ${root}: billing`);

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
