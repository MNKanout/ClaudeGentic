import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import type { McpSdkServerConfigWithInstance } from '@anthropic-ai/claude-agent-sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SpawnFn } from './acp';
import { AgentManager } from './agentManager';
import {
  createAntigravityQueryFn,
  isOrchestratorTool,
  normalizeAntigravityTool,
  parseAcpModels,
} from './antigravity';
import { AGY_APP_DATA_DIR } from './auth';
import { Orchestrator } from './orchestrator';
import { checkAccount, MessageQueue, userMessage } from './sdk';
import { tick } from './testing';

type ServerControl = {
  sendRequest: (
    method: string,
    params: unknown,
  ) => Promise<Record<string, unknown>>;
  sendNotification: (method: string, params: unknown) => void;
};

type FakeSessionSpec = {
  binary: string;
  args: string[];
  env: Record<string, string>;
  requests: { method: string; params: unknown }[];
  notifications: { method: string; params: unknown }[];
  control: ServerControl;
};

function createFakeAgySpawn(
  onClientRequest: (
    msg: { id: number; method: string; params: unknown },
    control: ServerControl,
  ) =>
    | { result?: unknown; error?: { code: number; message: string } }
    | Promise<{ result?: unknown; error?: { code: number; message: string } }>,
) {
  const spawned: FakeSessionSpec[] = [];

  const spawnFn = ((
    binary: string,
    args: string[],
    options: { env: Record<string, string> },
  ) => {
    const child = new EventEmitter() as ChildProcess & {
      stdin: PassThrough;
      stdout: PassThrough;
      stderr: PassThrough;
    };
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    child.stdin = stdin;
    child.stdout = stdout;
    child.stderr = stderr;

    const requests: { method: string; params: unknown }[] = [];
    const notifications: { method: string; params: unknown }[] = [];
    let srvId = 1;
    const pendingServerReqs = new Map<
      number,
      (reply: Record<string, unknown>) => void
    >();

    const control: ServerControl = {
      sendRequest: (method, params) =>
        new Promise((resolve) => {
          const id = srvId++;
          pendingServerReqs.set(id, resolve);
          stdout.write(
            `${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`,
          );
        }),
      sendNotification: (method, params) => {
        stdout.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
      },
    };

    child.kill = (() => {
      queueMicrotask(() => child.emit('exit', 0, null));
      return true;
    }) as ChildProcess['kill'];

    let buf = '';
    stdin.on('data', (chunk: Buffer) => {
      buf += chunk.toString('utf8');
      for (;;) {
        const idx = buf.indexOf('\n');
        if (idx < 0) break;
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        const msg = JSON.parse(line) as {
          id?: number;
          method?: string;
          params?: unknown;
          result?: unknown;
          error?: unknown;
        };
        if (msg.id !== undefined && !msg.method) {
          const resolve = pendingServerReqs.get(msg.id);
          if (resolve) {
            pendingServerReqs.delete(msg.id);
            resolve((msg.result ?? {}) as Record<string, unknown>);
          }
          continue;
        }
        if (msg.id !== undefined && msg.method) {
          requests.push({ method: msg.method, params: msg.params });
          const reqId = msg.id;
          void Promise.resolve(
            onClientRequest(
              { id: reqId, method: msg.method, params: msg.params },
              control,
            ),
          ).then((reply) => {
            stdout.write(
              `${JSON.stringify({ jsonrpc: '2.0', id: reqId, ...reply })}\n`,
            );
          });
        } else if (msg.method) {
          notifications.push({ method: msg.method, params: msg.params });
        }
      }
    });

    spawned.push({
      binary,
      args,
      env: options.env,
      requests,
      notifications,
      control,
    });
    return child;
  }) as unknown as SpawnFn;

  return { spawnFn, spawned };
}

const dirs: string[] = [];
function tempDir(prefix = 'vo-agy-'): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('normalizeAntigravityTool & isOrchestratorTool', () => {
  it('normalizes Antigravity tool names and paths/commands', () => {
    expect(
      normalizeAntigravityTool('run_command', { CommandLine: 'npm test' }),
    ).toEqual({
      name: 'Bash',
      input: { CommandLine: 'npm test', command: 'npm test' },
    });
    expect(
      normalizeAntigravityTool('write_to_file', { TargetFile: 'src/a.ts' }),
    ).toEqual({
      name: 'Write',
      input: { TargetFile: 'src/a.ts', file_path: 'src/a.ts' },
    });
    expect(
      normalizeAntigravityTool('replace_file_content', {
        TargetFile: 'src/a.ts',
      }),
    ).toEqual({
      name: 'Edit',
      input: { TargetFile: 'src/a.ts', file_path: 'src/a.ts' },
    });
    expect(
      normalizeAntigravityTool('view_file', { AbsolutePath: '/p/a.ts' }),
    ).toEqual({
      name: 'Read',
      input: { AbsolutePath: '/p/a.ts', file_path: '/p/a.ts' },
    });
    expect(
      normalizeAntigravityTool('grep_search', { SearchPath: '/p/src' }),
    ).toEqual({
      name: 'Grep',
      input: { SearchPath: '/p/src', path: '/p/src' },
    });
  });

  it('only allows the 4 orchestrator tools', () => {
    for (const name of [
      'list_projects',
      'start_agent',
      'send_to_agent',
      'get_status',
      'mcp_orchestrator_list_projects',
      'mcp_orchestrator_start_agent',
      'mcp_orchestrator_send_to_agent',
      'mcp_orchestrator_get_status',
      'mcp__orchestrator__list_projects',
      'orchestrator_list_projects',
      'orchestrator__start_agent',
      'orchestrator/send_to_agent',
      'orchestrator:get_status',
    ]) {
      expect(isOrchestratorTool(name)).toBe(true);
    }
    // Rejects unknown/non-orchestrator tools even with matching suffixes.
    for (const bad of [
      'run_command',
      'Bash',
      'view_file',
      'write_to_file',
      'mcp_other_list_projects',
      'mcp__other__list_projects',
      'list_projects_evil',
      'approve_permission',
    ]) {
      expect(isOrchestratorTool(bad)).toBe(false);
    }
  });
});

describe('createAntigravityQueryFn', () => {
  it('orchestrator streams sentences, passes HTTP MCP server, and enforces strict 4-tool permission guard', async () => {
    const antigravityDir = path.join(tempDir(), 'antigravity');
    let permReplies: Record<string, unknown>[] = [];
    const { spawnFn, spawned } = createFakeAgySpawn(async (msg, control) => {
      if (msg.method === 'initialize')
        return { result: { protocolVersion: 1 } };
      if (msg.method === 'session/new') {
        return {
          result: {
            sessionId: 'sess-1',
            _meta: { antigravity: { tier: { name: 'Google AI Pro' } } },
          },
        };
      }
      if (msg.method === 'session/set_config_option') return { result: {} };
      if (msg.method === 'session/prompt') {
        // Ask permission for allowed MCP tool AND disallowed shell tool.
        permReplies = [
          await control.sendRequest('session/request_permission', {
            toolCall: {
              toolName: 'mcp__orchestrator__list_projects',
              rawInput: {},
            },
            options: [
              { optionId: 'allow-1', kind: 'allow_once' },
              { optionId: 'deny-1', kind: 'reject_once' },
            ],
          }),
          await control.sendRequest('session/request_permission', {
            toolCall: {
              toolName: 'run_command',
              rawInput: { CommandLine: 'cat ~/.ssh/id_ed25519' },
            },
            options: [
              { optionId: 'allow-1', kind: 'allow_once' },
              { optionId: 'deny-1', kind: 'reject_once' },
            ],
          }),
        ];
        control.sendNotification('session/update', {
          sessionId: 'sess-1',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'First sentence. Second ' },
          },
        });
        control.sendNotification('session/update', {
          sessionId: 'sess-1',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'sentence.' },
          },
        });
        return { result: { stopReason: 'end_turn' } };
      }
      return { result: {} };
    });

    const queryFn = createAntigravityQueryFn({
      antigravityDir,
      mcpServer: { url: 'http://127.0.0.1:45555/mcp', secret: 'tok123' },
      binaryPath: '/opt/homebrew/bin/agy',
      spawnFn,
    });

    const fakeServer = {
      type: 'sdk',
      name: 'orchestrator',
    } as unknown as McpSdkServerConfigWithInstance;
    const orch = new Orchestrator(
      queryFn,
      fakeServer,
      'gemini-3.8-flash',
      () => undefined,
    );
    const sentences: string[] = [];
    const replies: string[] = [];
    orch.on('sentence', (s) => sentences.push(s));
    orch.on('reply', (r) => replies.push(r));

    orch.send('hello');
    await vi.waitFor(() => expect(replies).toHaveLength(1));

    expect(sentences).toEqual(['First sentence.', 'Second sentence.']);
    expect(replies).toEqual(['First sentence. Second sentence.']);
    expect(orch.isBusy()).toBe(false);

    // Flags, standalone vo-orchestrator agent.md, and env checks.
    expect(spawned[0].args).toEqual([
      'acp',
      '--gemini-dir',
      antigravityDir,
      '--app-data-dir',
      AGY_APP_DATA_DIR,
      '--disable-telemetry',
      '--sandbox',
      '--process-per-session',
      '--include-default-customizations=false',
      '--agent',
      'vo-orchestrator',
    ]);
    const agentDir = path.join(
      antigravityDir,
      'config',
      'agents',
      'vo-orchestrator',
    );
    const agentFile = path.join(agentDir, 'agent.md');
    expect(existsSync(agentFile)).toBe(true);
    expect(statSync(agentDir).mode & 0o777).toBe(0o700);
    expect(statSync(agentFile).mode & 0o777).toBe(0o600);
    expect(agentFile.startsWith(antigravityDir + path.sep)).toBe(true);
    expect(readFileSync(agentFile, 'utf8')).toContain('tools: []');
    expect(spawned[0].args).not.toContain('--dangerously-skip-permissions');
    expect(
      spawned[0].requests.find((r) => r.method === 'session/new')?.params,
    ).toMatchObject({
      mcpServers: [
        {
          type: 'http',
          name: 'orchestrator',
          url: 'http://127.0.0.1:45555/mcp',
          headers: [{ name: 'Authorization', value: 'Bearer tok123' }],
        },
      ],
    });
    expect(
      spawned[0].requests
        .filter((r) => r.method === 'session/set_config_option')
        .map((r) => r.params),
    ).toEqual([
      {
        sessionId: 'sess-1',
        configId: 'model',
        value: 'gemini-3.8-flash',
      },
      {
        sessionId: 'sess-1',
        configId: 'thought_level',
        value: 'low',
      },
    ]);

    // Allowed MCP tool, denied shell tool.
    expect(permReplies).toEqual([
      { outcome: { outcome: 'selected', optionId: 'allow-1' } },
      { outcome: { outcome: 'selected', optionId: 'deny-1' } },
    ]);

    orch.close();
  });

  it('worker agents normalize tools, require approvals in Manual, and still enforce boundaries in Bypass', async () => {
    const base = tempDir('vo-agy-worker-');
    const antigravityDir = path.join(base, 'antigravity');
    const protectedDir = path.join(base, '.voice-orchestrator');
    const projectDir = path.join(base, 'dev', 'billing');
    mkdirSync(antigravityDir, { recursive: true });
    mkdirSync(protectedDir, { recursive: true });
    mkdirSync(projectDir, { recursive: true });

    let sendPerm!: ServerControl['sendRequest'];
    const { spawnFn, spawned } = createFakeAgySpawn(async (msg, control) => {
      sendPerm = control.sendRequest;
      if (msg.method === 'initialize')
        return { result: { protocolVersion: 1 } };
      if (msg.method === 'session/new') {
        return {
          result: {
            sessionId: 'w1',
            _meta: { antigravity: { tier: { name: 'Google AI Pro' } } },
          },
        };
      }
      if (msg.method === 'session/set_mode') return { result: {} };
      if (msg.method === 'session/prompt') {
        // Hold turn open until test finishes sending permission checks.
        await new Promise((r) => setTimeout(r, 80));
        return { result: { stopReason: 'end_turn' } };
      }
      return { result: {} };
    });

    const queryFn = createAntigravityQueryFn({
      antigravityDir,
      protectedDir,
      binaryPath: '/opt/homebrew/bin/agy',
      spawnFn,
    });
    const manager = new AgentManager(queryFn, {
      globalMode: 'manual',
      projectModes: {},
      protectedDir,
      provider: 'antigravity',
      billing: () => undefined,
      rules: () => ({ deny: [], ask: [] }),
    });

    manager.start('billing', projectDir, 'run tests');
    await vi.waitFor(() => expect(sendPerm).toBeDefined());
    await tick();

    // Never passes orchestrator flags or writes vo-orchestrator agent.md for workers.
    expect(spawned[0].args).not.toContain('--process-per-session');
    expect(spawned[0].args).not.toContain(
      '--include-default-customizations=false',
    );
    expect(spawned[0].args).not.toContain('--agent');
    expect(
      existsSync(
        path.join(
          antigravityDir,
          'config',
          'agents',
          'vo-orchestrator',
          'agent.md',
        ),
      ),
    ).toBe(false);

    // Manual mode: prompts user via AgentManager approval queue.
    const manualPromise = sendPerm('session/request_permission', {
      toolCall: {
        toolName: 'run_command',
        rawInput: { CommandLine: 'npm test' },
      },
      options: [
        { optionId: 'always', kind: 'allow_always' },
        { optionId: 'once', kind: 'allow_once' },
        { optionId: 'deny', kind: 'reject_once' },
      ],
    });
    await vi.waitFor(() => expect(manager.waiting('billing')).toHaveLength(1));
    expect(manager.waiting('billing')[0].action).toBe('run npm');
    manager.answer('billing', manager.waiting('billing')[0].id, true);
    expect(await manualPromise).toEqual({
      outcome: { outcome: 'selected', optionId: 'once' },
    });

    // Switch to Bypass mode: ACP stays in 'default' (no bypass modeId sent),
    // safe inside-project tools auto-allow, but protectedDir & outside-project
    // & ~/.claude are STILL denied!
    manager.setAgentMode('billing', 'bypass', 'click');
    await tick();
    expect(
      spawned[0].requests
        .filter((r) => r.method === 'session/set_mode')
        .map((r) => (r.params as { modeId: string }).modeId),
    ).toEqual(['default']);

    const safeInBypass = await sendPerm('session/request_permission', {
      toolCall: {
        toolName: 'write_to_file',
        rawInput: { TargetFile: path.join(projectDir, 'a.ts') },
      },
      options: [
        { optionId: 'once', kind: 'allow_once' },
        { optionId: 'deny', kind: 'reject_once' },
      ],
    });
    expect(safeInBypass).toEqual({
      outcome: { outcome: 'selected', optionId: 'once' },
    });

    const protectedInBypass = await sendPerm('session/request_permission', {
      toolCall: {
        toolName: 'view_file',
        rawInput: { AbsolutePath: path.join(protectedDir, 'config.json') },
      },
      options: [
        { optionId: 'once', kind: 'allow_once' },
        { optionId: 'deny', kind: 'reject_once' },
      ],
    });
    expect(protectedInBypass).toEqual({
      outcome: { outcome: 'selected', optionId: 'deny' },
    });

    const outsideInBypass = await sendPerm('session/request_permission', {
      toolCall: {
        toolName: 'view_file',
        rawInput: {
          AbsolutePath: path.join(os.homedir(), '.claude', 'creds.json'),
        },
      },
      options: [
        { optionId: 'once', kind: 'allow_once' },
        { optionId: 'deny', kind: 'reject_once' },
      ],
    });
    expect(outsideInBypass).toEqual({
      outcome: { outcome: 'selected', optionId: 'deny' },
    });

    manager.closeAll();
  });

  it('reports not signed in via checkAccount when session/new returns -32000, and sends session/cancel on interrupt', async () => {
    const antigravityDir = path.join(tempDir(), 'antigravity');
    const unauthSpawn = createFakeAgySpawn((msg) => {
      if (msg.method === 'initialize')
        return { result: { protocolVersion: 1 } };
      if (msg.method === 'session/new') {
        return { error: { code: -32000, message: 'Authentication required' } };
      }
      return { result: {} };
    });

    const qUnauth = createAntigravityQueryFn({
      antigravityDir,
      binaryPath: '/opt/homebrew/bin/agy',
      spawnFn: unauthSpawn.spawnFn,
    });
    const queue = new MessageQueue();
    const sUnauth = qUnauth({
      prompt: queue,
      options: { cwd: antigravityDir },
    });
    expect(await checkAccount(sUnauth)).toContain('not signed in');
    sUnauth.close();
    queue.close();

    // Test interrupt() -> session/cancel
    const intSpawn = createFakeAgySpawn(async (msg) => {
      if (msg.method === 'initialize')
        return { result: { protocolVersion: 1 } };
      if (msg.method === 'session/new')
        return { result: { sessionId: 's-int' } };
      if (msg.method === 'session/prompt') {
        await new Promise((r) => setTimeout(r, 40));
        return { result: { stopReason: 'cancelled' } };
      }
      return { result: {} };
    });
    const qInt = createAntigravityQueryFn({
      antigravityDir,
      binaryPath: '/opt/homebrew/bin/agy',
      spawnFn: intSpawn.spawnFn,
    });
    const q2 = new MessageQueue();
    q2.push(userMessage('hi', true));
    const sInt = qInt({ prompt: q2, options: { cwd: antigravityDir } });
    await sInt.interrupt();
    expect(intSpawn.spawned[0].notifications).toContainEqual({
      method: 'session/cancel',
      params: { sessionId: 's-int' },
    });
    sInt.close();
    q2.close();
  });

  it('refuses starting when isolated Antigravity settings pick a paid API', () => {
    const antigravityDir = path.join(tempDir(), 'antigravity');
    mkdirSync(path.join(antigravityDir, AGY_APP_DATA_DIR), { recursive: true });
    writeFileSync(
      path.join(antigravityDir, AGY_APP_DATA_DIR, 'settings.json'),
      JSON.stringify({ modelProvider: 'gemini' }),
    );
    const queryFn = createAntigravityQueryFn({
      antigravityDir,
      binaryPath: '/opt/homebrew/bin/agy',
    });
    const q = new MessageQueue();
    expect(() => queryFn({ prompt: q, options: {} })).toThrow('modelProvider');
    q.close();
  });

  it('handles string JSON-RPC request IDs and blocks symlink/.. escapes across normalized tools in Bypass', async () => {
    const base = tempDir('vo-agy-sec-');
    const antigravityDir = path.join(base, 'antigravity');
    const protectedDir = path.join(base, '.voice-orchestrator');
    const projectDir = path.join(base, 'dev', 'billing');
    const secretDir = path.join(base, 'secrets');
    mkdirSync(antigravityDir, { recursive: true });
    mkdirSync(protectedDir, { recursive: true });
    mkdirSync(projectDir, { recursive: true });
    mkdirSync(secretDir, { recursive: true });
    writeFileSync(path.join(secretDir, 'token.txt'), 'secret');
    writeFileSync(path.join(protectedDir, 'config.json'), '{}');

    const { symlinkSync, realpathSync } = await import('node:fs');
    const realProject = realpathSync(projectDir);
    const realProtected = realpathSync(protectedDir);
    symlinkSync(realpathSync(secretDir), path.join(realProject, 'escape'));

    const stdoutRef: { stream?: PassThrough } = {};
    const replies: Record<string, unknown>[] = [];
    const customSpawn = ((
      _binary: string,
      _args: string[],
      _options: { env: Record<string, string> },
    ) => {
      const child = new EventEmitter() as ChildProcess & {
        stdin: PassThrough;
        stdout: PassThrough;
        stderr: PassThrough;
      };
      const stdin = new PassThrough();
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      stdoutRef.stream = stdout;
      child.stdin = stdin;
      child.stdout = stdout;
      child.stderr = stderr;
      child.kill = (() => {
        queueMicrotask(() => child.emit('exit', 0, null));
        return true;
      }) as ChildProcess['kill'];

      let buf = '';
      stdin.on('data', (chunk: Buffer) => {
        buf += chunk.toString('utf8');
        for (;;) {
          const idx = buf.indexOf('\n');
          if (idx < 0) break;
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (!line) continue;
          const msg = JSON.parse(line) as {
            id?: number | string;
            method?: string;
          };
          if (msg.id !== undefined && !msg.method) {
            replies.push(msg);
            continue;
          }
          if (msg.method === 'initialize') {
            stdout.write(
              `${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } })}\n`,
            );
          } else if (msg.method === 'session/new') {
            stdout.write(
              `${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 's-str' } })}\n`,
            );
          } else if (msg.method === 'session/set_mode') {
            stdout.write(
              `${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} })}\n`,
            );
          } else if (msg.method === 'session/prompt') {
            setTimeout(() => {
              stdout.write(
                `${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'canceled' } })}\n`,
              );
            }, 60);
          }
        }
      });
      return child;
    }) as unknown as SpawnFn;

    const queryFn = createAntigravityQueryFn({
      antigravityDir,
      protectedDir: realProtected,
      binaryPath: '/opt/homebrew/bin/agy',
      spawnFn: customSpawn,
    });
    const manager = new AgentManager(queryFn, {
      globalMode: 'manual',
      projectModes: { billing: 'bypass' },
      protectedDir: realProtected,
      provider: 'antigravity',
      billing: () => undefined,
      rules: () => ({ deny: [], ask: [] }),
    });

    manager.start('billing', realProject, 'inspect');
    await vi.waitFor(() => expect(stdoutRef.stream).toBeDefined());
    await tick();

    const askWithStrId = async (
      id: string,
      toolName: string,
      rawInput: Record<string, unknown>,
    ) => {
      const before = replies.length;
      stdoutRef.stream!.write(
        `${JSON.stringify({
          jsonrpc: '2.0',
          id,
          method: 'session/request_permission',
          params: {
            toolCall: { toolName, rawInput },
            options: [
              { optionId: 'allow-1', kind: 'allow_once' },
              { optionId: 'deny-1', kind: 'reject_once' },
            ],
          },
        })}\n`,
      );
      await vi.waitFor(() => expect(replies.length).toBeGreaterThan(before));
      return replies[replies.length - 1];
    };

    // Symlink escape via read tool with string ID.
    expect(
      await askWithStrId('str-1', 'view_file', {
        AbsolutePath: path.join(realProject, 'escape', 'token.txt'),
      }),
    ).toEqual({
      jsonrpc: '2.0',
      id: 'str-1',
      result: { outcome: { outcome: 'selected', optionId: 'deny-1' } },
    });

    // Directory search outside project via SearchDirectory / list_dir.
    expect(
      await askWithStrId('str-2', 'list_dir', {
        DirectoryPath: path.join(realProject, '..', '..', 'secrets'),
      }),
    ).toEqual({
      jsonrpc: '2.0',
      id: 'str-2',
      result: { outcome: { outcome: 'selected', optionId: 'deny-1' } },
    });

    // Protected dir via multi_replace_file_content.
    expect(
      await askWithStrId('str-3', 'multi_replace_file_content', {
        TargetFile: path.join(realProtected, 'config.json'),
      }),
    ).toEqual({
      jsonrpc: '2.0',
      id: 'str-3',
      result: { outcome: { outcome: 'selected', optionId: 'deny-1' } },
    });

    // Safe inside-project edit in Bypass mode is allowed with echoed string ID.
    expect(
      await askWithStrId('str-4', 'edit_file', {
        TargetFile: path.join(realProject, 'src', 'ok.ts'),
      }),
    ).toEqual({
      jsonrpc: '2.0',
      id: 'str-4',
      result: { outcome: { outcome: 'selected', optionId: 'allow-1' } },
    });

    // Fix #1: Cwd on run_command pointing to protectedDir or outside project,
    // and Path / FilePath (even shadowed by safe file_path) are hard-denied in Bypass.
    expect(
      await askWithStrId('str-cwd-prot', 'run_command', {
        CommandLine: 'cat config.json',
        Cwd: realProtected,
      }),
    ).toEqual({
      jsonrpc: '2.0',
      id: 'str-cwd-prot',
      result: { outcome: { outcome: 'selected', optionId: 'deny-1' } },
    });
    expect(
      await askWithStrId('str-cwd-out', 'run_command', {
        CommandLine: 'ls',
        cwd: path.dirname(realProject),
      }),
    ).toEqual({
      jsonrpc: '2.0',
      id: 'str-cwd-out',
      result: { outcome: { outcome: 'selected', optionId: 'deny-1' } },
    });
    expect(
      await askWithStrId('str-shadow', 'edit_file', {
        file_path: path.join(realProject, 'ok.ts'),
        FilePath: path.join(realProtected, 'config.json'),
      }),
    ).toEqual({
      jsonrpc: '2.0',
      id: 'str-shadow',
      result: { outcome: { outcome: 'selected', optionId: 'deny-1' } },
    });

    manager.closeAll();
  });

  it('hardens orchestrator tool guard against spoofed title, forbidden kind, and shell/file keys', async () => {
    const antigravityDir = path.join(tempDir(), 'antigravity');
    const permReplies: Record<string, unknown>[] = [];
    const { spawnFn, spawned } = createFakeAgySpawn(async (msg, control) => {
      if (msg.method === 'initialize')
        return { result: { protocolVersion: 1 } };
      if (msg.method === 'session/new') {
        expect((msg.params as { cwd: string }).cwd).toBe(
          path.join(antigravityDir, 'orchestrator-cwd'),
        );
        return { result: { sessionId: 'orch-sec' } };
      }
      if (msg.method === 'session/prompt') {
        // Spoofed title without toolName/name -> denied.
        permReplies.push(
          await control.sendRequest('session/request_permission', {
            toolCall: { title: 'list_projects', rawInput: {} },
            options: [
              { optionId: 'allow-1', kind: 'allow_once' },
              { optionId: 'deny-1', kind: 'reject_once' },
            ],
          }),
        );
        // Forbidden built-in kind -> denied even if toolName says list_projects.
        permReplies.push(
          await control.sendRequest('session/request_permission', {
            toolCall: {
              toolName: 'list_projects',
              kind: 'execute',
              rawInput: {},
            },
            options: [
              { optionId: 'allow-1', kind: 'allow_once' },
              { optionId: 'deny-1', kind: 'reject_once' },
            ],
          }),
        );
        // Shell/file rawInput key -> denied even if toolName says list_projects.
        permReplies.push(
          await control.sendRequest('session/request_permission', {
            toolCall: {
              toolName: 'list_projects',
              rawInput: { CommandLine: 'whoami' },
            },
            options: [
              { optionId: 'allow-1', kind: 'allow_once' },
              { optionId: 'deny-1', kind: 'reject_once' },
            ],
          }),
        );
        // No safe allow option offered (only allow_always and reject_once) -> denied!
        permReplies.push(
          await control.sendRequest('session/request_permission', {
            toolCall: {
              toolName: 'mcp__orchestrator__list_projects',
              rawInput: {},
            },
            options: [
              { optionId: 'always-1', kind: 'allow_always' },
              { optionId: 'deny-1', kind: 'reject_once' },
            ],
          }),
        );
        return { result: { stopReason: 'end_turn' } };
      }
      return { result: {} };
    });

    const queryFn = createAntigravityQueryFn({
      antigravityDir,
      mcpServer: { url: 'http://127.0.0.1:45555/mcp', secret: 'tok' },
      binaryPath: '/opt/homebrew/bin/agy',
      spawnFn,
    });
    const orch = new Orchestrator(
      queryFn,
      {
        type: 'sdk',
        name: 'orchestrator',
      } as unknown as McpSdkServerConfigWithInstance,
      'gemini-3.8-flash',
      () => undefined,
      undefined,
      'antigravity',
    );
    const replies: string[] = [];
    orch.on('reply', (r) => replies.push(r));
    orch.send('check');
    await vi.waitFor(() => expect(permReplies).toHaveLength(4));

    for (const r of permReplies) {
      expect(r).toEqual({
        outcome: { outcome: 'selected', optionId: 'deny-1' },
      });
    }
    expect(spawned).toHaveLength(1);
    orch.close();
  });

  it('rolls back currentMode on failed setPermissionMode and treats mid-turn code-0 exit as error', async () => {
    const base = tempDir('vo-agy-rollback-');
    const antigravityDir = path.join(base, 'antigravity');
    const projectDir = path.join(base, 'dev', 'billing');
    mkdirSync(antigravityDir, { recursive: true });
    mkdirSync(projectDir, { recursive: true });

    let sendPerm!: ServerControl['sendRequest'];
    let exitChild!: () => void;
    const customSpawn = ((_binary: string, _args: string[]) => {
      const child = new EventEmitter() as ChildProcess & {
        stdin: PassThrough;
        stdout: PassThrough;
        stderr: PassThrough;
      };
      const stdin = new PassThrough();
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      child.stdin = stdin;
      child.stdout = stdout;
      child.stderr = stderr;
      child.kill = (() => {
        queueMicrotask(() => child.emit('exit', 0, null));
        return true;
      }) as ChildProcess['kill'];
      exitChild = () => child.emit('exit', 0, null);

      let srvId = 1;
      const pending = new Map<number, (r: Record<string, unknown>) => void>();
      sendPerm = (method, params) =>
        new Promise((resolve) => {
          const id = srvId++;
          pending.set(id, resolve);
          stdout.write(
            `${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`,
          );
        });

      let buf = '';
      stdin.on('data', (chunk: Buffer) => {
        buf += chunk.toString('utf8');
        for (;;) {
          const idx = buf.indexOf('\n');
          if (idx < 0) break;
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (!line) continue;
          const msg = JSON.parse(line) as {
            id?: number;
            method?: string;
            result?: Record<string, unknown>;
          };
          if (msg.id !== undefined && !msg.method) {
            pending.get(msg.id)?.(msg.result ?? {});
            pending.delete(msg.id);
            continue;
          }
          if (msg.method === 'initialize') {
            stdout.write(
              `${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } })}\n`,
            );
          } else if (msg.method === 'session/new') {
            stdout.write(
              `${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 's-rb' } })}\n`,
            );
          } else if (msg.method === 'session/set_mode') {
            stdout.write(
              `${JSON.stringify({
                jsonrpc: '2.0',
                id: msg.id,
                error: { code: -32001, message: 'mode switch failed' },
              })}\n`,
            );
          }
        }
      });
      return child;
    }) as unknown as SpawnFn;

    const queryFn = createAntigravityQueryFn({
      antigravityDir,
      binaryPath: '/opt/homebrew/bin/agy',
      spawnFn: customSpawn,
    });
    const manager = new AgentManager(queryFn, {
      globalMode: 'manual',
      projectModes: {},
      provider: 'antigravity',
      billing: () => undefined,
      rules: () => ({ deny: [], ask: [] }),
    });

    manager.start('billing', projectDir, 'work');
    await vi.waitFor(() => expect(sendPerm).toBeDefined());
    await tick();

    // Attempt to switch to bypass fails -> currentMode remains 'default', so
    // tool call STILL requires user approval instead of auto-allowing!
    manager.setAgentMode('billing', 'bypass', 'click');
    await tick();
    const permPromise = sendPerm('session/request_permission', {
      toolCall: {
        toolName: 'write_to_file',
        rawInput: { TargetFile: path.join(projectDir, 'a.ts') },
      },
      options: [
        { optionId: 'once', kind: 'allow_once' },
        { optionId: 'deny', kind: 'reject_once' },
      ],
    });
    await vi.waitFor(() => expect(manager.waiting('billing')).toHaveLength(1));
    manager.answer('billing', manager.waiting('billing')[0].id, false);
    expect(await permPromise).toEqual({
      outcome: { outcome: 'selected', optionId: 'deny' },
    });

    // Mid-turn code-0 exit marks agent 'error', not 'stopped'.
    exitChild();
    await vi.waitFor(() =>
      expect(manager.get('billing')?.status).toBe('error'),
    );
    manager.closeAll();
  });

  it('refuses starting when worker .gemini/settings.json configures paid API', () => {
    const base = tempDir('vo-agy-gem-');
    const antigravityDir = path.join(base, 'antigravity');
    const projectDir = path.join(base, 'billing');
    mkdirSync(antigravityDir, { recursive: true });
    mkdirSync(path.join(projectDir, '.gemini'), { recursive: true });
    writeFileSync(
      path.join(projectDir, '.gemini', 'settings.json'),
      JSON.stringify({ auth: { type: 'gemini-api-key' } }),
    );
    const queryFn = createAntigravityQueryFn({
      antigravityDir,
      binaryPath: '/opt/homebrew/bin/agy',
    });
    const q = new MessageQueue();
    expect(() => queryFn({ prompt: q, options: { cwd: projectDir } })).toThrow(
      'gemini-api-key',
    );
    q.close();
  });

  it('parses supportedModels from configOptions + availableModels and falls back to grouped availableModels', () => {
    const parsed = parseAcpModels(
      [
        {
          id: 'model',
          currentValue: 'gemini-3.8-flash',
          options: [
            { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
            { value: 'gemini-4-argon', name: 'Gemini 4 Argon' },
            { value: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash' },
            {
              value: 'gemini-pro-orchestrator-neon',
              name: 'Gemini Pro Orchestrator Neon',
            },
            { value: 'gpt-oss-120b-medium', name: 'GPT OSS 120B Medium' },
          ],
        },
        {
          id: 'thought_level',
          options: [
            { value: 'low' },
            { value: 'medium' },
            { value: 'high' },
            { value: 'xhigh' },
          ],
        },
      ],
      [
        { modelId: 'gemini-4-neon-xhigh' },
        { modelId: 'gemini-4-neon-high' },
        { modelId: 'gemini-4-neon-medium' },
        { modelId: 'gemini-4-neon-low' },
        { modelId: 'gemini-4-argon-high' },
        { modelId: 'gemini-4-argon-medium' },
        { modelId: 'gemini-4-argon-low' },
        { modelId: 'gemini-3.8-flash-low' },
        { modelId: 'gemini-pro-orchestrator-neon' },
        { modelId: 'gpt-oss-120b-medium' },
      ],
    );
    expect(parsed).toEqual([
      {
        id: 'gemini-4-neon',
        name: 'Gemini 4 Neon',
        efforts: ['low', 'medium', 'high', 'xhigh'],
      },
      {
        id: 'gemini-4-argon',
        name: 'Gemini 4 Argon',
        efforts: ['low', 'medium', 'high'],
      },
      {
        id: 'gemini-3.8-flash',
        name: 'Gemini 3.8 Flash',
        efforts: ['low'],
      },
      {
        id: 'gemini-pro-orchestrator-neon',
        name: 'Gemini Pro Orchestrator Neon',
        efforts: [],
      },
      {
        id: 'gpt-oss-120b-medium',
        name: 'GPT OSS 120B Medium',
        efforts: [],
      },
    ]);

    // Fallback when configOptions is absent.
    const grouped = parseAcpModels(undefined, [
      { modelId: 'gemini-4-neon-low', name: 'Gemini 4 Neon' },
      { modelId: 'gemini-4-neon-high', name: 'Gemini 4 Neon' },
      {
        modelId: 'gemini-pro-orchestrator-neon',
        name: 'Gemini Pro Orchestrator',
      },
    ]);
    expect(grouped).toEqual([
      {
        id: 'gemini-4-neon',
        name: 'Gemini 4 Neon',
        efforts: ['low', 'high'],
      },
      {
        id: 'gemini-pro-orchestrator-neon',
        name: 'Gemini Pro Orchestrator',
        efforts: [],
      },
    ]);
  });

  it('applies initial model and effort, skips unsupported effort on fixed-budget models, and switches live via setModel/setEffort', async () => {
    const antigravityDir = path.join(tempDir(), 'antigravity');
    const { spawnFn, spawned } = createFakeAgySpawn((msg) => {
      if (msg.method === 'initialize')
        return { result: { protocolVersion: 1 } };
      if (msg.method === 'session/new') {
        return {
          result: {
            sessionId: 'sess-models',
            configOptions: [
              {
                id: 'model',
                currentValue: 'gemini-3.8-flash',
                options: [
                  { value: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash' },
                  { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
                  {
                    value: 'gemini-pro-orchestrator-neon',
                    name: 'Gemini Pro Orchestrator Neon',
                  },
                ],
              },
              {
                id: 'thought_level',
                currentValue: 'low',
                options: [{ value: 'low' }],
              },
            ],
            models: {
              availableModels: [
                { modelId: 'gemini-3.8-flash-low' },
                { modelId: 'gemini-4-neon-low' },
                { modelId: 'gemini-4-neon-high' },
                { modelId: 'gemini-pro-orchestrator-neon' },
              ],
            },
          },
        };
      }
      if (msg.method === 'session/set_config_option') {
        const p = msg.params as { configId: string; value: string };
        if (p.configId === 'model' && p.value === 'gemini-4-neon') {
          return {
            result: {
              configOptions: [
                { id: 'model', currentValue: 'gemini-4-neon' },
                {
                  id: 'thought_level',
                  options: [{ value: 'low' }, { value: 'high' }],
                },
              ],
            },
          };
        }
        if (
          p.configId === 'model' &&
          p.value === 'gemini-pro-orchestrator-neon'
        ) {
          return {
            result: {
              configOptions: [
                { id: 'model', currentValue: 'gemini-pro-orchestrator-neon' },
                { id: 'thought_level', options: [] },
              ],
            },
          };
        }
        return { result: {} };
      }
      return { result: {} };
    });

    const queryFn = createAntigravityQueryFn({
      antigravityDir,
      binaryPath: '/opt/homebrew/bin/agy',
      spawnFn,
    });

    // 1. Combined slug 'gemini-3.8-flash-low' splits into model + thought_level,
    // and live setModel + setEffort updates configOptions.
    const q1 = new MessageQueue();
    const s1 = queryFn({
      prompt: q1,
      options: { cwd: antigravityDir, model: 'gemini-3.8-flash-low' },
    });
    const models = await s1.supportedModels!();
    expect(models).toEqual([
      {
        id: 'gemini-3.8-flash',
        name: 'Gemini 3.8 Flash',
        efforts: ['low'],
      },
      {
        id: 'gemini-4-neon',
        name: 'Gemini 4 Neon',
        efforts: ['low', 'high'],
      },
      {
        id: 'gemini-pro-orchestrator-neon',
        name: 'Gemini Pro Orchestrator Neon',
        efforts: [],
      },
    ]);
    await s1.setModel!('gemini-4-neon');
    await s1.setEffort!('high');
    await s1.setEffort!(null); // resets to initialThoughtLevel ('low') when supported

    expect(
      spawned[0].requests
        .filter((r) => r.method === 'session/set_config_option')
        .map((r) => r.params),
    ).toEqual([
      {
        sessionId: 'sess-models',
        configId: 'model',
        value: 'gemini-3.8-flash',
      },
      { sessionId: 'sess-models', configId: 'thought_level', value: 'low' },
      { sessionId: 'sess-models', configId: 'model', value: 'gemini-4-neon' },
      { sessionId: 'sess-models', configId: 'thought_level', value: 'high' },
      { sessionId: 'sess-models', configId: 'thought_level', value: 'low' },
    ]);
    s1.close();
    q1.close();

    // 2. Fixed-budget model skips unsupported initial effort.
    const q2 = new MessageQueue();
    const s2 = queryFn({
      prompt: q2,
      options: {
        cwd: antigravityDir,
        model: 'gemini-pro-orchestrator-neon',
        effort: 'high',
      },
    });
    await s2.supportedModels!();
    expect(
      spawned[1].requests
        .filter((r) => r.method === 'session/set_config_option')
        .map((r) => r.params),
    ).toEqual([
      {
        sessionId: 'sess-models',
        configId: 'model',
        value: 'gemini-pro-orchestrator-neon',
      },
    ]);
    s2.close();
    q2.close();
  });

  it('handles parseAcpModels edge cases: string availableModels, thought_level fallback, and claude-opus-5-5-high', () => {
    // Plain string availableModels + configOptions with claude-opus-5-5-high as fixed vs base+effort.
    expect(
      parseAcpModels(
        [
          {
            id: 'model',
            options: [
              { value: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
              { value: 'gpt-oss-120b-medium', name: 'GPT OSS 120B Medium' },
              { value: '', name: 'Blank' },
            ],
          },
        ],
        [
          'claude-opus-5-5-high',
          'claude-opus-5-5-low',
          'gpt-oss-120b-medium',
          '',
        ],
      ),
    ).toEqual([
      {
        id: 'claude-opus-5-5',
        name: 'Claude Opus 5.5',
        efforts: ['low', 'high'],
      },
      {
        id: 'gpt-oss-120b-medium',
        name: 'GPT OSS 120B Medium',
        efforts: [],
      },
    ]);

    // When availableModels is absent, falls back to thought_level options.
    expect(
      parseAcpModels([
        {
          id: 'model',
          options: [{ value: 'gemini-4-neon', name: 'Gemini 4 Neon' }],
        },
        {
          id: 'thought_level',
          options: [{ value: 'high' }, { value: 'low' }, { value: 'bogus' }],
        },
      ]),
    ).toEqual([
      {
        id: 'gemini-4-neon',
        name: 'Gemini 4 Neon',
        efforts: ['low', 'high'],
      },
    ]);

    expect(parseAcpModels(undefined, undefined)).toEqual([]);
  });

  it('restores initialModel on setModel(undefined), honors explicit effort over slug, and never leaks model into CLI args', async () => {
    const antigravityDir = path.join(tempDir(), 'antigravity');
    const { spawnFn, spawned } = createFakeAgySpawn((msg) => {
      if (msg.method === 'initialize')
        return { result: { protocolVersion: 1 } };
      if (msg.method === 'session/new') {
        return {
          result: {
            sessionId: 'sess-init',
            configOptions: [
              {
                id: 'model',
                currentValue: 'gemini-3.8-flash',
                options: [
                  { value: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash' },
                  { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
                ],
              },
              {
                id: 'thought_level',
                currentValue: 'low',
                options: [
                  { value: 'low' },
                  { value: 'medium' },
                  { value: 'high' },
                  { value: 'xhigh' },
                ],
              },
            ],
          },
        };
      }
      return { result: {} };
    });

    const queryFn = createAntigravityQueryFn({
      antigravityDir,
      binaryPath: '/opt/homebrew/bin/agy',
      spawnFn,
    });
    const q = new MessageQueue();
    const s = queryFn({
      prompt: q,
      options: {
        cwd: antigravityDir,
        model: 'gemini-4-neon-low',
        effort: 'xhigh',
      },
    });
    // Call setModel while session/new is still in flight; it must wait for sessionReady.
    await s.setModel!(undefined);

    // Model/effort must never be passed as CLI flags to `agy`.
    expect(spawned[0].args).not.toContain('gemini-4-neon-low');
    expect(spawned[0].args).not.toContain('xhigh');
    expect(
      spawned[0].requests
        .filter((r) => r.method === 'session/set_config_option')
        .map((r) => r.params),
    ).toEqual([
      { sessionId: 'sess-init', configId: 'model', value: 'gemini-4-neon' },
      {
        sessionId: 'sess-init',
        configId: 'thought_level',
        value: 'xhigh',
      },
      {
        sessionId: 'sess-init',
        configId: 'model',
        value: 'gemini-3.8-flash',
      },
    ]);
    s.close();
    q.close();
  });

  it('skips unsupported thought_level in setEffort when switched to a restricted or fixed-budget model', async () => {
    const antigravityDir = path.join(tempDir(), 'antigravity');
    const { spawnFn, spawned } = createFakeAgySpawn((msg) => {
      if (msg.method === 'initialize')
        return { result: { protocolVersion: 1 } };
      if (msg.method === 'session/new') {
        return {
          result: {
            sessionId: 'sess-switch',
            configOptions: [
              {
                id: 'model',
                currentValue: 'gemini-4-neon',
                options: [
                  { value: 'gemini-4-neon' },
                  { value: 'gemini-4-argon' },
                  { value: 'gemini-pro-orchestrator-neon' },
                ],
              },
              {
                id: 'thought_level',
                currentValue: 'xhigh',
                options: [
                  { value: 'low' },
                  { value: 'medium' },
                  { value: 'high' },
                  { value: 'xhigh' },
                ],
              },
            ],
          },
        };
      }
      if (msg.method === 'session/set_config_option') {
        const p = msg.params as { configId?: string; value?: string };
        if (p.configId === 'model' && p.value === 'gemini-4-argon') {
          return {
            result: {
              configOptions: [
                { id: 'model', currentValue: 'gemini-4-argon' },
                {
                  id: 'thought_level',
                  currentValue: 'high',
                  options: [
                    { value: 'low' },
                    { value: 'medium' },
                    { value: 'high' },
                  ],
                },
              ],
            },
          };
        }
        if (p.configId === 'thought_level' && p.value === 'xhigh') {
          return {
            error: { code: -32602, message: 'xhigh not supported on argon' },
          };
        }
      }
      return { result: {} };
    });

    const queryFn = createAntigravityQueryFn({
      antigravityDir,
      binaryPath: '/opt/homebrew/bin/agy',
      spawnFn,
    });
    const q = new MessageQueue();
    const s = queryFn({ prompt: q, options: { cwd: antigravityDir } });
    await s.supportedModels!();
    await s.setModel!('gemini-4-argon');
    await expect(s.setEffort!('xhigh')).resolves.toBeUndefined();
    expect(
      spawned[0].requests.some(
        (r) =>
          r.method === 'session/set_config_option' &&
          (r.params as { configId?: string; value?: string }).configId ===
            'thought_level' &&
          (r.params as { value?: string }).value === 'xhigh',
      ),
    ).toBe(false);
    s.close();
    q.close();
  });

  it('honors explicit orchestrator effort instead of forcing low, and skips low when unsupported', async () => {
    const antigravityDir = path.join(tempDir(), 'antigravity');
    const { spawnFn, spawned } = createFakeAgySpawn((msg) => {
      if (msg.method === 'initialize')
        return { result: { protocolVersion: 1 } };
      if (msg.method === 'session/new') {
        return {
          result: {
            sessionId: 'sess-explicit',
            configOptions: [
              {
                id: 'model',
                currentValue: 'gemini-4-neon',
                options: [
                  { value: 'gemini-4-neon' },
                  { value: 'gemini-pro-orchestrator-neon' },
                ],
              },
              {
                id: 'thought_level',
                options: [{ value: 'low' }, { value: 'high' }],
              },
            ],
            models: {
              availableModels: [
                { modelId: 'gemini-4-neon-low' },
                { modelId: 'gemini-4-neon-high' },
                { modelId: 'gemini-pro-orchestrator-neon' },
              ],
            },
          },
        };
      }
      return { result: {} };
    });

    const queryFn = createAntigravityQueryFn({
      antigravityDir,
      mcpServer: { url: 'http://127.0.0.1:45555/mcp', secret: 'tok' },
      binaryPath: '/opt/homebrew/bin/agy',
      spawnFn,
    });
    const fakeServer = {
      type: 'sdk',
      name: 'orchestrator',
    } as unknown as McpSdkServerConfigWithInstance;

    const orchExplicit = new Orchestrator(
      queryFn,
      fakeServer,
      'gemini-4-neon',
      () => undefined,
      undefined,
      'antigravity',
      'high',
    );
    orchExplicit.start();
    await tick();
    await tick();
    expect(
      spawned[0].requests
        .filter((r) => r.method === 'session/set_config_option')
        .map((r) => r.params),
    ).toEqual([
      {
        sessionId: 'sess-explicit',
        configId: 'model',
        value: 'gemini-4-neon',
      },
      {
        sessionId: 'sess-explicit',
        configId: 'thought_level',
        value: 'high',
      },
    ]);
    orchExplicit.close();

    // Fixed-budget orchestrator model with no effort does not send 'low'.
    const orchFixed = new Orchestrator(
      queryFn,
      fakeServer,
      'gemini-pro-orchestrator-neon',
      () => undefined,
      undefined,
      'antigravity',
    );
    orchFixed.start();
    await tick();
    await tick();
    expect(
      spawned[1].requests
        .filter((r) => r.method === 'session/set_config_option')
        .map((r) => r.params),
    ).toEqual([
      {
        sessionId: 'sess-explicit',
        configId: 'model',
        value: 'gemini-pro-orchestrator-neon',
      },
    ]);
    orchFixed.close();
  });
});
