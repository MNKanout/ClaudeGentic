import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import type { SpawnFn } from './acp';
import {
  AGY_APP_DATA_DIR,
  antigravityPaidSettings,
  checkAntigravityAuth,
  checkClaudeAuth,
  cleanAgyEnv,
  findBinary,
  signInAntigravity,
  signInClaude,
  signOutAntigravity,
  signOutClaude,
} from './auth';

type FakeAcpHandler = (msg: {
  id?: number;
  method: string;
  params?: Record<string, unknown>;
}) => { result?: unknown; error?: { code: number; message: string } } | void;

function fakeAcpSpawn(
  handler: FakeAcpHandler,
  recorded?: { binary: string; args: string[]; env: Record<string, string> }[],
): SpawnFn {
  return ((
    binary: string,
    args: string[],
    options: { env: Record<string, string> },
  ) => {
    recorded?.push({ binary, args, env: options.env });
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
          method: string;
          params?: Record<string, unknown>;
        };
        const reply = handler(msg);
        if (reply && msg.id !== undefined) {
          stdout.write(
            `${JSON.stringify({ jsonrpc: '2.0', id: msg.id, ...reply })}\n`,
          );
        }
      }
    });
    return child;
  }) as unknown as SpawnFn;
}

const dirs: string[] = [];
function tempDir(prefix = 'vo-auth-'): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('findBinary and cleanAgyEnv', () => {
  it('finds binaries in extraPaths, homebrew, local bin and PATH', () => {
    expect(
      findBinary(
        'agy',
        ['/custom/agy'],
        (p) => p === '/custom/agy',
        '/usr/bin',
        '/home/u',
      ),
    ).toBe('/custom/agy');
    expect(
      findBinary(
        'claude',
        [],
        (p) => p === '/opt/homebrew/bin/claude',
        '',
        '/home/u',
      ),
    ).toBe('/opt/homebrew/bin/claude');
    expect(
      findBinary(
        'agy',
        [],
        (p) => p === '/home/u/.local/bin/agy',
        '',
        '/home/u',
      ),
    ).toBe('/home/u/.local/bin/agy');
    expect(
      findBinary(
        'agy',
        [],
        (p) => p === '/opt/tools/agy',
        '/bin:/opt/tools',
        '/home/u',
      ),
    ).toBe('/opt/tools/agy');
    expect(findBinary('agy', [], () => false, '/bin', '/home/u')).toBe(
      undefined,
    );
  });

  it('cleanAgyEnv strips Anthropic, Claude, Gemini and Google API env vars', () => {
    const env = cleanAgyEnv({
      PATH: '/usr/bin',
      ANTHROPIC_API_KEY: 'sk-ant',
      CLAUDE_CODE_USE_VERTEX: '1',
      GEMINI_API_KEY: 'gem',
      GOOGLE_API_KEY: 'goog',
      GOOGLE_GENAI_USE_VERTEXAI: 'true',
      HOME: '/Users/me',
    });
    expect(env).toEqual({ PATH: '/usr/bin', HOME: '/Users/me' });
  });
});

describe('antigravityPaidSettings', () => {
  it('allows missing, empty, or oauth-personal settings', () => {
    const dir = tempDir();
    expect(antigravityPaidSettings(dir)).toBeUndefined();
    const agySub = path.join(dir, AGY_APP_DATA_DIR);
    mkdirSync(agySub, { recursive: true });
    writeFileSync(path.join(agySub, 'settings.json'), '');
    expect(antigravityPaidSettings(dir)).toBeUndefined();
    writeFileSync(
      path.join(agySub, 'settings.json'),
      JSON.stringify({ auth: { type: 'oauth-personal' }, useG1Credits: false }),
    );
    expect(antigravityPaidSettings(dir)).toBeUndefined();
  });

  it.each([
    ['invalid JSON', '{oops', 'not valid JSON'],
    ['modelProvider gemini', { modelProvider: 'gemini' }, 'modelProvider'],
    ['useG1Credits true', { useG1Credits: true }, 'useG1Credits'],
    ['gemini-api-key', { auth: { type: 'gemini-api-key' } }, 'gemini-api-key'],
    [
      'agent-platform',
      { auth: { selectedType: 'agent-platform' } },
      'agent-platform',
    ],
    ['oauth-business', { auth: { type: 'oauth-business' } }, 'oauth-business'],
    ['vertex-ai allowlist', { auth: { type: 'vertex-ai' } }, 'vertex-ai'],
    [
      'security.auth non-personal',
      { security: { auth: { selectedType: 'compute-default-credentials' } } },
      'compute-default-credentials',
    ],
    [
      'GEMINI_API_KEY in env',
      { env: { GEMINI_API_KEY: 'x' } },
      'GEMINI_API_KEY',
    ],
    [
      'GOOGLE_GENAI_USE_VERTEXAI in env',
      { env: { GOOGLE_GENAI_USE_VERTEXAI: 'true' } },
      'GOOGLE_GENAI_USE_VERTEXAI',
    ],
    [
      'GOOGLE_APPLICATION_CREDENTIALS in env',
      { env: { GOOGLE_APPLICATION_CREDENTIALS: '/tmp/sa.json' } },
      'GOOGLE_APPLICATION_CREDENTIALS',
    ],
    [
      'GOOGLE_CLOUD_PROJECT in env',
      { env: { GOOGLE_CLOUD_PROJECT: 'my-proj' } },
      'GOOGLE_CLOUD_PROJECT',
    ],
  ])('refuses %s', (_name, contents, mention) => {
    const dir = tempDir();
    const agySub = path.join(dir, AGY_APP_DATA_DIR);
    mkdirSync(agySub, { recursive: true });
    writeFileSync(
      path.join(agySub, 'settings.json'),
      typeof contents === 'string' ? contents : JSON.stringify(contents),
    );
    expect(antigravityPaidSettings(dir)).toContain(mention);
  });

  it('checks <antigravityDir>/settings.json and project .gemini/settings*.json', () => {
    const dir = tempDir();
    const cwd = tempDir('vo-proj-');
    mkdirSync(path.join(cwd, '.gemini'), { recursive: true });
    writeFileSync(
      path.join(cwd, '.gemini', 'settings.local.json'),
      JSON.stringify({ auth: { selectedType: 'gemini-api-key' } }),
    );
    expect(antigravityPaidSettings(dir, cwd)).toContain('gemini-api-key');

    rmSync(path.join(cwd, '.gemini', 'settings.local.json'));
    writeFileSync(
      path.join(cwd, '.gemini', 'settings.json'),
      JSON.stringify({ modelProvider: 'gemini' }),
    );
    expect(antigravityPaidSettings(dir, cwd)).toContain('modelProvider');

    writeFileSync(
      path.join(dir, 'settings.json'),
      JSON.stringify({ auth: { type: 'oauth-business' } }),
    );
    expect(antigravityPaidSettings(dir)).toContain('oauth-business');
  });
});

describe('Claude standalone auth', () => {
  it('accepts signed-in claude.ai firstParty subscription with CLAUDE_CONFIG_DIR', async () => {
    const claudeConfigDir = path.join(tempDir(), 'claude');
    const calls: { args: string[]; env: Record<string, string> }[] = [];
    const auth = await checkClaudeAuth({
      claudeConfigDir,
      binaryPath: '/opt/homebrew/bin/claude',
      execFn: async (_bin, args, env) => {
        calls.push({ args, env });
        return {
          code: 0,
          stdout: JSON.stringify({
            loggedIn: true,
            authMethod: 'claude.ai',
            apiProvider: 'firstParty',
            email: 'user@example.com',
            subscriptionType: 'Claude Max',
          }),
          stderr: '',
        };
      },
    });
    expect(auth).toEqual({
      status: 'signed-in',
      provider: 'claude',
      account: 'user@example.com',
      plan: 'Claude Max',
    });
    expect(calls[0].args).toEqual(['auth', 'status', '--json']);
    expect(calls[0].env.CLAUDE_CONFIG_DIR).toBe(claudeConfigDir);
  });

  it('reports signed-out when loggedIn is false', async () => {
    const claudeConfigDir = path.join(tempDir(), 'claude');
    const auth = await checkClaudeAuth({
      claudeConfigDir,
      binaryPath: '/opt/homebrew/bin/claude',
      execFn: async () => ({
        code: 1,
        stdout: JSON.stringify({ loggedIn: false }),
        stderr: '',
      }),
    });
    expect(auth).toEqual({ status: 'signed-out', provider: 'claude' });
  });

  it('refuses non-firstParty provider, non-claude.ai authMethod, or missing subscription', async () => {
    const claudeConfigDir = path.join(tempDir(), 'claude');
    const run = (payload: Record<string, unknown>) =>
      checkClaudeAuth({
        claudeConfigDir,
        binaryPath: '/opt/homebrew/bin/claude',
        execFn: async () => ({
          code: 0,
          stdout: JSON.stringify(payload),
          stderr: '',
        }),
      });
    expect(
      (
        await run({
          loggedIn: true,
          apiProvider: 'bedrock',
          authMethod: 'claude.ai',
          subscriptionType: 'max',
        })
      ).status,
    ).toBe('error');
    expect(
      (
        await run({
          loggedIn: true,
          apiProvider: 'firstParty',
          authMethod: 'console',
          subscriptionType: 'max',
        })
      ).status,
    ).toBe('error');
    expect(
      (
        await run({
          loggedIn: true,
          apiProvider: 'firstParty',
          authMethod: 'claude.ai',
        })
      ).status,
    ).toBe('error');
  });

  it('refuses paid settings inside standalone claudeConfigDir before running CLI', async () => {
    const claudeConfigDir = path.join(tempDir(), 'claude');
    mkdirSync(claudeConfigDir, { recursive: true });
    writeFileSync(
      path.join(claudeConfigDir, 'settings.json'),
      JSON.stringify({ env: { ANTHROPIC_API_KEY: 'sk-ant-123' } }),
    );
    let ran = false;
    const auth = await checkClaudeAuth({
      claudeConfigDir,
      binaryPath: '/opt/homebrew/bin/claude',
      execFn: async () => {
        ran = true;
        return { code: 0, stdout: '{}', stderr: '' };
      },
    });
    expect(ran).toBe(false);
    expect(auth.status).toBe('error');
    expect(auth.error).toContain('ANTHROPIC_API_KEY');
  });

  it('signs in via claude auth login --claudeai and signs out via logout + isolated dir cleanup', async () => {
    const parent = tempDir();
    const claudeConfigDir = path.join(parent, 'claude');
    mkdirSync(claudeConfigDir, { recursive: true });
    writeFileSync(path.join(claudeConfigDir, 'session.json'), '{}');
    writeFileSync(path.join(parent, 'config.json'), '{}');
    const calls: string[][] = [];
    const execFn = async (_bin: string, args: string[]) => {
      calls.push(args);
      if (args[1] === 'login') return { code: 0, stdout: '', stderr: '' };
      if (args[1] === 'status') {
        return {
          code: 0,
          stdout: JSON.stringify({
            loggedIn: true,
            authMethod: 'claude.ai',
            apiProvider: 'firstParty',
            email: 'a@b.c',
            subscriptionType: 'Pro',
          }),
          stderr: '',
        };
      }
      return { code: 0, stdout: '', stderr: '' };
    };
    const signedIn = await signInClaude({
      claudeConfigDir,
      binaryPath: '/opt/homebrew/bin/claude',
      execFn,
    });
    expect(signedIn).toEqual({
      status: 'signed-in',
      provider: 'claude',
      account: 'a@b.c',
      plan: 'Pro',
    });
    expect(calls[0]).toEqual(['auth', 'login', '--claudeai']);
    expect(calls[1]).toEqual(['auth', 'status', '--json']);

    const signedOut = await signOutClaude({
      claudeConfigDir,
      binaryPath: '/opt/homebrew/bin/claude',
      execFn,
    });
    expect(signedOut).toEqual({ status: 'signed-out', provider: 'claude' });
    expect(calls[2]).toEqual(['auth', 'logout']);
    expect(existsSync(path.join(claudeConfigDir, 'session.json'))).toBe(false);
    expect(existsSync(path.join(parent, 'config.json'))).toBe(true);
  });
});

describe('Antigravity standalone auth', () => {
  it('checks auth via isolated acp probe and extracts tier name', async () => {
    const antigravityDir = path.join(tempDir(), 'antigravity');
    const recorded: {
      binary: string;
      args: string[];
      env: Record<string, string>;
    }[] = [];
    const spawnFn = fakeAcpSpawn((msg) => {
      if (msg.method === 'initialize')
        return { result: { protocolVersion: 1 } };
      if (msg.method === 'session/new') {
        return {
          result: {
            sessionId: 's1',
            _meta: { antigravity: { tier: { name: 'Google AI Pro' } } },
          },
        };
      }
    }, recorded);

    const auth = await checkAntigravityAuth({
      antigravityDir,
      binaryPath: '/opt/homebrew/bin/agy',
      spawnFn,
    });
    expect(auth).toEqual({
      status: 'signed-in',
      provider: 'antigravity',
      plan: 'Google AI Pro',
    });
    expect(recorded[0].args).toEqual([
      'acp',
      '--gemini-dir',
      antigravityDir,
      '--app-data-dir',
      AGY_APP_DATA_DIR,
      '--disable-telemetry',
    ]);
  });

  it('returns signed-out when session/new fails with -32000', async () => {
    const antigravityDir = path.join(tempDir(), 'antigravity');
    const spawnFn = fakeAcpSpawn((msg) => {
      if (msg.method === 'initialize')
        return { result: { protocolVersion: 1 } };
      if (msg.method === 'session/new') {
        return { error: { code: -32000, message: 'Authentication required' } };
      }
    });
    expect(
      await checkAntigravityAuth({
        antigravityDir,
        binaryPath: '/opt/homebrew/bin/agy',
        spawnFn,
      }),
    ).toEqual({ status: 'signed-out', provider: 'antigravity' });
  });

  it('signs in with authenticate oauth-personal and confirms tier', async () => {
    const antigravityDir = path.join(tempDir(), 'antigravity');
    const methods: string[] = [];
    const spawnFn = fakeAcpSpawn((msg) => {
      methods.push(msg.method);
      if (msg.method === 'initialize')
        return { result: { protocolVersion: 1 } };
      if (msg.method === 'authenticate') {
        expect(msg.params).toEqual({ methodId: 'oauth-personal' });
        return { result: {} };
      }
      if (msg.method === 'session/new') {
        return {
          result: {
            sessionId: 's1',
            _meta: { antigravity: { tier: { name: 'Google AI Ultra' } } },
          },
        };
      }
    });
    const auth = await signInAntigravity({
      antigravityDir,
      binaryPath: '/opt/homebrew/bin/agy',
      spawnFn,
    });
    expect(auth).toEqual({
      status: 'signed-in',
      provider: 'antigravity',
      plan: 'Google AI Ultra',
    });
    expect(methods).toEqual(['initialize', 'authenticate', 'session/new']);
  });

  it('signs out via ACP auth/logout when supported, or clears isolated dir on fallback', async () => {
    const parent = tempDir();
    const antigravityDir = path.join(parent, 'antigravity');
    mkdirSync(path.join(antigravityDir, AGY_APP_DATA_DIR), { recursive: true });
    writeFileSync(
      path.join(antigravityDir, AGY_APP_DATA_DIR, 'creds.json'),
      '{}',
    );
    writeFileSync(path.join(parent, 'config.json'), '{}');

    const methods: string[] = [];
    const logoutSpawn = fakeAcpSpawn((msg) => {
      methods.push(msg.method);
      if (msg.method === 'initialize') {
        return { result: { agentCapabilities: { auth: { logout: {} } } } };
      }
      if (msg.method === 'auth/logout') return { result: {} };
    });
    expect(
      await signOutAntigravity({
        antigravityDir,
        binaryPath: '/opt/homebrew/bin/agy',
        spawnFn: logoutSpawn,
      }),
    ).toEqual({ status: 'signed-out', provider: 'antigravity' });
    expect(methods).toEqual(['initialize', 'auth/logout']);
    // When logout succeeded, files weren't even needed to be nuked; now test fallback:
    const fallbackSpawn = fakeAcpSpawn((msg) => {
      if (msg.method === 'initialize')
        return { result: { agentCapabilities: {} } };
    });
    await signOutAntigravity({
      antigravityDir,
      binaryPath: '/opt/homebrew/bin/agy',
      spawnFn: fallbackSpawn,
    });
    expect(existsSync(path.join(antigravityDir, AGY_APP_DATA_DIR))).toBe(false);
    // Parent directory files (e.g. config.json) are untouched.
    expect(existsSync(path.join(parent, 'config.json'))).toBe(true);
  });

  it('never deletes files outside a folder named antigravity during signOut fallback', async () => {
    const parent = tempDir();
    const notAgy = path.join(parent, '.gemini');
    mkdirSync(notAgy, { recursive: true });
    writeFileSync(path.join(notAgy, 'settings.json'), '{}');

    const fallbackSpawn = fakeAcpSpawn((msg) => {
      if (msg.method === 'initialize')
        return { result: { agentCapabilities: {} } };
    });
    await signOutAntigravity({
      antigravityDir: notAgy,
      binaryPath: '/opt/homebrew/bin/agy',
      spawnFn: fallbackSpawn,
    });
    expect(existsSync(path.join(notAgy, 'settings.json'))).toBe(true);
  });

  it('handles UTF-8 BOM in antigravityPaidSettings and reports errors cleanly for invalid CLI outputs', async () => {
    const dir = tempDir();
    const agySub = path.join(dir, AGY_APP_DATA_DIR);
    mkdirSync(agySub, { recursive: true });
    writeFileSync(
      path.join(agySub, 'settings.json'),
      `\uFEFF${JSON.stringify({ modelProvider: 'gemini' })}`,
    );
    expect(antigravityPaidSettings(dir)).toContain('modelProvider');

    const claudeDir = path.join(tempDir(), 'claude');
    expect(
      await checkClaudeAuth({
        claudeConfigDir: claudeDir,
        binaryPath: '/opt/homebrew/bin/claude',
        execFn: async () => ({ code: 0, stdout: 'not-json', stderr: '' }),
      }),
    ).toMatchObject({
      status: 'error',
      error: expect.stringContaining('JSON'),
    });

    expect(
      await signInClaude({
        claudeConfigDir: claudeDir,
        binaryPath: '/opt/homebrew/bin/claude',
        execFn: async () => ({ code: 1, stdout: '', stderr: 'cancelled' }),
      }),
    ).toEqual({ status: 'error', provider: 'claude', error: 'cancelled' });

    const agyDir = path.join(tempDir(), 'antigravity');
    const errSpawn = fakeAcpSpawn((msg) => {
      if (msg.method === 'initialize')
        return { result: { protocolVersion: 1 } };
      if (msg.method === 'session/new')
        return { error: { code: -32603, message: 'internal failure' } };
    });
    expect(
      await checkAntigravityAuth({
        antigravityDir: agyDir,
        binaryPath: '/opt/homebrew/bin/agy',
        spawnFn: errSpawn,
      }),
    ).toMatchObject({
      status: 'error',
      provider: 'antigravity',
      error: expect.stringContaining('internal failure'),
    });
  });
});
