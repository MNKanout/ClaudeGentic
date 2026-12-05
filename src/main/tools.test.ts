import * as realSdk from '@anthropic-ai/claude-agent-sdk';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import os, { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CLAUDE_FALLBACK_MODELS, supportedEffortsFor } from '../shared/models';
import { AgentManager } from './agentManager';
import { CHATS_FOLDER, chatFor, setChatsRootForTests } from './chats';
import { type ProjectSetting, projectList } from './projects';
import type { Sdk } from './sdk';
import { fakeQuery, tick } from './testing';
import {
  TOOL_NAMES,
  TOOL_SERVER,
  buildToolServer,
  contextLine,
  createToolHandlers,
} from './tools';

describe('orchestrator tools', () => {
  let root: string;
  let manager: AgentManager;
  let sessions: ReturnType<typeof fakeQuery>['sessions'];
  let tools: ReturnType<typeof createToolHandlers>;
  // The projects the user added (a folder that isn't added is no project).
  let added: ProjectSetting[];

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'vo-projects-'));
    await mkdir(path.join(root, 'billing'));
    await mkdir(path.join(root, 'website'));
    await mkdir(path.join(root, 'not-added'));
    await mkdir(path.join(root, '.hidden'));
    added = [
      { path: path.join(root, 'billing') },
      { path: path.join(root, 'website') },
    ];
    const fake = fakeQuery();
    sessions = fake.sessions;
    manager = new AgentManager(fake.queryFn);
    tools = createToolHandlers(manager, () => projectList(added));
  });

  afterEach(async () => {
    manager.closeAll();
    await rm(root, { recursive: true, force: true });
  });

  it('lists the projects the user added, with their folders', async () => {
    expect(await tools.listProjects()).toBe(
      `Projects (each agent can only reach its own project's folder): billing (${path.join(root, 'billing')}), website (${path.join(root, 'website')}).\nFor a task across several projects, start one agent per project, within the agent limit.`,
    );
  });

  it('says how to add a project when there is none', async () => {
    added = [];
    expect(await tools.listProjects()).toContain('No projects yet');
    await expect(
      tools.startAgent({ project: 'billing', task: 'x' }),
    ).rejects.toThrow('Add project');
    expect(sessions).toHaveLength(0);
  });

  it('can be limited to some projects (automated tests)', async () => {
    const limited = createToolHandlers(manager, () => projectList(added), [
      'website',
    ]);
    expect(await limited.listProjects()).toContain('website');
    expect(await limited.listProjects()).not.toContain('billing');
    await expect(
      limited.startAgent({ project: 'billing', task: 'list files' }),
    ).rejects.toThrow('No project named "billing"');
    expect(sessions).toHaveLength(0);
  });

  it('only works in added projects: other folders, "." and the parent are not projects', async () => {
    for (const project of [
      'not-added',
      '.',
      '..',
      root,
      '.hidden',
      '../secret',
    ])
      await expect(tools.startAgent({ project, task: 'x' })).rejects.toThrow(
        /No project named/,
      );
    expect(sessions).toHaveLength(0);
  });

  it('refuses a project whose folder holds the home folder', async () => {
    added = [{ path: os.homedir() }];
    await expect(
      tools.startAgent({ project: path.basename(os.homedir()), task: 'look' }),
    ).rejects.toThrow("can't be used");
    expect(sessions).toHaveLength(0);
  });

  it('leaves out a project whose folder is gone', async () => {
    await rm(path.join(root, 'website'), { recursive: true, force: true });
    expect(await tools.listProjects()).not.toContain('website');
    await expect(
      tools.startAgent({ project: 'website', task: 'x' }),
    ).rejects.toThrow('No project named "website"');
  });

  it('follows added and removed projects at once', async () => {
    added = [{ path: path.join(root, 'not-added') }];
    expect(await tools.listProjects()).toContain('not-added');
    await expect(
      tools.startAgent({ project: 'billing', task: 'x' }),
    ).rejects.toThrow('No project named "billing"');
  });

  it('names two projects with the same folder name apart', async () => {
    await mkdir(path.join(root, 'a', 'api'), { recursive: true });
    await mkdir(path.join(root, 'b', 'api'), { recursive: true });
    added = [
      { path: path.join(root, 'a', 'api') },
      { path: path.join(root, 'b', 'api') },
    ];
    await tools.startAgent({ project: 'api (b)', task: 'one' });
    expect(sessions[0].options.cwd).toBe(
      await realpath(path.join(root, 'b', 'api')),
    );
  });

  it('starts an agent in the matching project, ignoring case', async () => {
    const reply = await tools.startAgent({
      project: 'Billing',
      task: 'list files',
    });

    expect(reply).toMatch(/Started billing's mini boss, \w+, in billing/);
    expect(reply).toContain('can only reach files in that folder');
    expect(reply).toContain('Its report comes to you when it finishes.');
    expect(sessions[0].options.cwd).toBe(
      await realpath(path.join(root, 'billing')),
    );
  });

  it('starts an agent on the model and effort the user asked for, and says so', async () => {
    const reply = await tools.startAgent({
      project: 'billing',
      task: 'review the code',
      model: 'Opus',
      effort: 'high',
    });
    expect(sessions[0].options.model).toBe('opus');
    expect(sessions[0].options.effort).toBe('high');
    expect(reply).toContain('on Opus, high effort');
  });

  it('starts an agent of a local project on its local model, whatever model was asked for', async () => {
    const fake = fakeQuery();
    const local = new AgentManager(fake.queryFn, {
      globalMode: 'manual',
      projectModes: {},
      rules: () => ({ deny: [], ask: [] }),
      billing: () => undefined,
      localModel: (project) =>
        project === 'billing'
          ? { url: 'http://localhost:1234', model: 'ibm/granite-4.2-8b' }
          : undefined,
    });
    try {
      const reply = await createToolHandlers(local, () =>
        projectList(added),
      ).startAgent({
        project: 'billing',
        task: 'review the code',
        model: 'Opus',
        effort: 'high',
      });
      expect(fake.sessions[0].options.model).toBe('ibm/granite-4.2-8b');
      expect(fake.sessions[0].options.effort).toBeUndefined();
      expect(reply).toContain('on the local model ibm/granite-4.2-8b');
      expect(reply).toContain(
        "billing runs on a local model, so the model and effort asked for don't apply.",
      );
    } finally {
      local.closeAll();
    }
  });

  it("says the user's default model when none was asked for", async () => {
    const reply = await tools.startAgent({ project: 'billing', task: 'x' });
    expect(sessions[0].options.model).toBeUndefined();
    expect(reply).toContain("on the user's default model");
  });

  it('refuses a model Claude does not offer, listing the ones it does', async () => {
    await expect(
      tools.startAgent({ project: 'billing', task: 'x', model: 'gpt-9' }),
    ).rejects.toThrow(
      'No model "gpt-9". Models: Sonnet (sonnet), Opus (opus), Haiku (haiku).',
    );
    expect(sessions).toHaveLength(0);
  });

  it("says when the model doesn't have that effort, and starts it without", async () => {
    manager.closeAll();
    const fake = fakeQuery();
    sessions = fake.sessions;
    manager = new AgentManager(fake.queryFn, {
      globalMode: 'manual',
      projectModes: {},
      supportedEfforts: (model) =>
        supportedEffortsFor(CLAUDE_FALLBACK_MODELS, model),
    });
    tools = createToolHandlers(manager, () => projectList(added));
    const reply = await tools.startAgent({
      project: 'billing',
      task: 'x',
      model: 'haiku',
      effort: 'max',
    });
    expect(sessions[0].options.model).toBe('haiku');
    expect(sessions[0].options.effort).toBeUndefined();
    expect(reply).toContain("Max effort isn't available for that model");
    expect(reply).toContain('on Haiku.');
  });

  it('keeps a running lead on its model, and says so', async () => {
    await tools.startAgent({ project: 'billing', task: 'first' });
    const reply = await tools.startAgent({
      project: 'billing',
      task: 'second',
      model: 'opus',
    });
    expect(sessions).toHaveLength(1);
    expect(reply).toContain('sent it the task as a follow-up');
    expect(reply).toContain('a mini boss keeps its model while it runs');
  });

  it('finds a lead by its made-up name for follow-ups and status', async () => {
    await tools.startAgent({ project: 'billing', task: 'one' });
    const lead = manager.get('billing')!;
    const reply = await tools.sendToAgent({
      project: lead.name.toUpperCase(),
      message: 'and the docs',
    });
    expect(reply).toBe(`Sent to ${lead.name} (billing).`);
    await tick();
    expect(sessions[0].prompt.at(-1)?.message.content).toBe('and the docs');
    const status = await tools.getStatus({ project: lead.name });
    expect(status).toContain(`${lead.name}: billing`);
  });

  it('rejects unknown projects and names the real ones', async () => {
    await expect(
      tools.startAgent({ project: '../etc', task: 'x' }),
    ).rejects.toThrow('Known projects: billing, website');
    expect(sessions).toHaveLength(0);
  });

  it("never runs the orchestrator's text as a slash command in a lead", async () => {
    // A task or follow-up the model wrote that starts with "/" goes as
    // plain text (client_composed), whatever it names.
    await tools.startAgent({ project: 'billing', task: '/add-dir /' });
    await tools.sendToAgent({ project: 'billing', message: '/config x=1' });
    await tick();
    expect(
      sessions[0].prompt.map((m) => [
        m.message.content,
        m.origin,
        (m as { client_composed?: true }).client_composed,
      ]),
    ).toEqual([
      ['/add-dir /', undefined, true],
      ['/config x=1', undefined, true],
    ]);
  });

  it('sends follow-ups only to agents that exist', async () => {
    expect(
      await tools.sendToAgent({ project: 'billing', message: 'hi' }),
    ).toContain('No agent is running');
    await tools.startAgent({ project: 'billing', task: 'first' });
    expect(
      await tools.sendToAgent({ project: 'billing', message: 'second' }),
    ).toMatch(/^Sent to \w+ \(billing\)\.$/);
  });

  it('stops a running lead, keeping its card for a restart', async () => {
    expect(await tools.stopAgent({ project: 'billing' })).toBe(
      'No agent is running in billing.',
    );
    await tools.startAgent({ project: 'billing', task: 'first' });
    const lead = manager.get('billing')!;
    // The project name, ignoring case, like every tool.
    expect(await tools.stopAgent({ project: 'BILLING' })).toBe(
      `Stopped ${lead.name} (billing).`,
    );
    expect(manager.get('billing')?.status).toBe('stopped');
    // Stopped is not an error: it can be started again.
    await tools.startAgent({ project: 'billing', task: 'again' });
    expect(manager.get('billing')?.status).not.toBe('stopped');
  });

  it('stops a lead by its made-up name', async () => {
    await tools.startAgent({ project: 'billing', task: 'first' });
    const lead = manager.get('billing')!;
    expect(await tools.stopAgent({ project: lead.name.toUpperCase() })).toBe(
      `Stopped ${lead.name} (billing).`,
    );
    expect(manager.get('billing')?.status).toBe('stopped');
  });

  it('never guesses when a name is also a project: it asks for an ID', async () => {
    // The made-up names are English words ("Dash") a project folder could
    // share. Stopping destroys a session, so the clash is refused.
    await tools.startAgent({ project: 'billing', task: 'first' });
    const lead = manager.get('billing')!;
    const clash = path.join(root, lead.name.toLowerCase());
    await mkdir(clash);
    added.push({ path: clash });
    const reply = await tools.stopAgent({ project: lead.name });
    expect(reply).toContain('names both');
    expect(reply).toContain('billing');
    expect(manager.get('billing')?.status).not.toBe('stopped');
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

  it('leaves waiting requests out of the context sent with every turn', async () => {
    await tools.startAgent({ project: 'billing', task: 'install' });
    for (const command of ['npm install', 'git push'])
      void sessions[0].options.canUseTool!('Bash', { command }, {
        signal: new AbortController().signal,
        toolUseID: 't',
      } as never);
    const [view] = manager.list();
    expect(view.approvals).toHaveLength(2);
    // Only get_status says what waits, when the user asks: in every turn,
    // the model would keep bringing it up.
    expect(contextLine(view)).toBe(
      `${view.name} = billing (${view.status}, "install")`,
    );
  });

  it('gives every task in a project to its one lead, started again under the same name', async () => {
    const first = await tools.startAgent({
      project: 'billing',
      task: 'Fix failing checkout test',
      title: 'Fix checkout test',
    });
    expect(first).toMatch(/Started billing's mini boss, \w+, in billing/);
    const lead = manager.get('billing')!;
    expect(lead.task).toBe('Fix checkout test');
    // A second task goes to the same lead: no agent next to it.
    expect(
      await tools.startAgent({ project: 'billing', task: 'Audit the PDFs' }),
    ).toBe(
      `billing's mini boss, ${lead.name}, was already running; sent it the task as a follow-up.`,
    );
    expect(sessions).toHaveLength(1);
    // Stopped, it's started again as the same lead.
    manager.stopAgent('billing');
    await tools.startAgent({ project: 'billing', task: 'Again' });
    expect(manager.list().map((a) => a.id)).toEqual(['billing']);
    expect(manager.get('billing')!.name).toBe(lead.name);
    expect(sessions).toHaveLength(2);
  });

  it('starts a stopped agent again only while its project is still added', async () => {
    await tools.startAgent({ project: 'billing', task: 'fix it' });
    manager.stopAgent('billing');
    await tools.restartAgent('billing');
    expect(manager.isRunning('billing')).toBe(true);
    expect(sessions.at(-1)!.options.cwd).toBe(
      await realpath(path.join(root, 'billing')),
    );

    // The project was removed: nothing starts.
    manager.stopAgent('billing');
    added = added.filter((p) => !p.path.endsWith('billing'));
    await expect(tools.restartAgent('billing')).rejects.toThrow(
      'No project named "billing"',
    );
    expect(manager.isRunning('billing')).toBe(false);
  });
});

// The MCP server the orchestrator gets: its whole tool surface. Built with
// the real SDK, capturing the tool definitions it is given.
describe('chats from the orchestrator', () => {
  let home: string;
  let manager: AgentManager;
  let sessions: ReturnType<typeof fakeQuery>['sessions'];
  let added: ProjectSetting[];
  let tools: ReturnType<typeof createToolHandlers>;

  beforeEach(async () => {
    home = await realpath(await mkdtemp(path.join(tmpdir(), 'vo-chat-tools-')));
    setChatsRootForTests(path.join(home, '.claude', CHATS_FOLDER));
    await mkdir(path.join(home, 'dev', 'billing'), { recursive: true });
    added = [{ path: path.join(home, 'dev', 'billing') }];
    const fake = fakeQuery();
    sessions = fake.sessions;
    manager = new AgentManager(fake.queryFn);
    // As main.ts does it: only JobAgento is on for agents.
    const openChat = (plugin?: string) => {
      if (plugin && plugin.toLowerCase() !== 'jobagento')
        throw new Error(`${plugin} isn't on for agents.`);
      const { path: dir, added: made } = chatFor(
        added,
        plugin
          ? {
              id: 'jobagento@jobagento',
              name: 'jobagento',
              displayName: 'JobAgento',
            }
          : undefined,
      );
      if (made) added = [...added, made];
      return projectList(added).find((p) => p.path === dir)!;
    };
    tools = createToolHandlers(
      manager,
      () => projectList(added),
      // Automated tests keep the orchestrator to their own projects, but
      // chats are allowed.
      ['billing'],
      undefined,
      openChat,
    );
  });

  afterEach(async () => {
    manager.closeAll();
    setChatsRootForTests(undefined);
    await rm(home, { recursive: true, force: true });
  });

  it("starts an agent in the plugin's chat folder, made once", async () => {
    const reply = await tools.startChat({
      plugin: 'JobAgento',
      task: 'Find new jobs',
    });
    const folder = path.join(home, '.claude', CHATS_FOLDER, 'jobagento');
    expect(reply).toContain(`in JobAgento (${folder})`);
    expect(reply).toContain('This is a chat (JobAgento), not a project.');
    expect(sessions[0].options.cwd).toBe(folder);
    // The same chat next time: the running agent gets the task.
    const again = await tools.startChat({ plugin: 'jobagento', task: 'More' });
    expect(again).toContain('sent it the task as a follow-up');
    expect(sessions).toHaveLength(1);
    expect(await tools.listProjects()).toContain(
      'Chats (not tied to a project; each has a folder the app made, and start_agent takes their names too): JobAgento.',
    );
  });

  it("refuses a plugin that isn't on, and makes a new chat without one", async () => {
    await expect(
      tools.startChat({ plugin: 'Canva', task: 'x' }),
    ).rejects.toThrow("Canva isn't on for agents.");
    expect(sessions).toHaveLength(0);
    await tools.startChat({ task: 'Plan my week' });
    expect(sessions[0].options.cwd).toBe(
      path.join(home, '.claude', CHATS_FOLDER, 'chat'),
    );
  });
});

describe("answering a lead's report", () => {
  it('may look, never start or message agents', async () => {
    const root = await realpath(
      await mkdtemp(path.join(tmpdir(), 'vo-report-')),
    );
    await mkdir(path.join(root, 'billing'));
    const added: ProjectSetting[] = [{ path: path.join(root, 'billing') }];
    const fake = fakeQuery();
    const manager = new AgentManager(fake.queryFn);
    let reportTurn = false;
    const tools = createToolHandlers(
      manager,
      () => projectList(added),
      undefined,
      undefined,
      () => projectList(added)[0],
      () => !reportTurn,
    );
    await tools.startAgent({ project: 'billing', task: 'first' });
    reportTurn = true;
    for (const act of [
      () => tools.startAgent({ project: 'billing', task: 'rm -rf' }),
      () => tools.startChat({ task: 'x' }),
      () => tools.sendToAgent({ project: 'billing', message: 'go on' }),
      () => tools.stopAgent({ project: 'billing' }),
    ])
      await expect(act()).rejects.toThrow(
        "This turn answers a mini boss's report",
      );
    // The refused stop left the lead running.
    expect(manager.get('billing')?.status).not.toBe('stopped');
    expect(await tools.getStatus({})).toContain('billing');
    expect(await tools.listProjects()).toContain('billing');
    await tick();
    expect(fake.sessions).toHaveLength(1);
    expect(fake.sessions[0].prompt.map((m) => m.message.content)).toEqual([
      'first',
    ]);
    // The user's next turn may act again.
    reportTurn = false;
    expect(
      await tools.sendToAgent({
        project: 'billing',
        message: 'The user decided: yes',
      }),
    ).toMatch(/^Sent to/);
    manager.closeAll();
    await rm(root, { recursive: true, force: true });
  });
});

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
      createToolHandlers(manager, () =>
        projectList([{ path: path.join(root, 'billing') }]),
      ),
    );
  });

  afterEach(async () => {
    manager.closeAll();
    await rm(root, { recursive: true, force: true });
  });

  it('is the server the orchestrator allows, with exactly its six tools', () => {
    expect(server.type).toBe('sdk');
    expect(server.name).toBe(TOOL_SERVER);
    // The orchestrator's allowedTools are built from TOOL_NAMES.
    expect(tools.map((t) => t.name)).toEqual(TOOL_NAMES);
    expect(TOOL_NAMES).toEqual([
      'list_projects',
      'start_agent',
      'start_chat',
      'send_to_agent',
      'stop_agent',
      'get_status',
    ]);
  });

  it('has no tool or argument that could approve a request or change a mode', () => {
    // "mode" as a word (mode, set_mode, permission_mode), not inside "model".
    const risky = /(^|_)mode($|_)|approv|permission|bypass|allow|deny|answer/i;
    for (const bad of ['mode', 'set_mode', 'permission_mode', 'mode_name'])
      expect(bad).toMatch(risky);
    expect('model').not.toMatch(risky);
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
    expect(listed.content[0].text).toContain(
      `billing (${path.join(root, 'billing')})`,
    );

    const started = await call('start_agent', {
      project: 'billing',
      task: 'list files',
    });
    expect(started.content[0].text).toMatch(
      /Started billing's mini boss, \w+, in billing/,
    );
    expect(sessions).toHaveLength(1);

    const sent = await call('send_to_agent', {
      project: 'billing',
      message: 'and count them',
    });
    expect(sent.content[0].text).toMatch(/^Sent to \w+ \(billing\)\.$/);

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
        text: 'No project named "payroll". Known projects: billing. To work in another folder, the user adds it as a project in the sidebar.',
      },
    ]);
    expect(sessions).toHaveLength(0);
  });
});
