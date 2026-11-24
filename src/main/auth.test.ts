import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  checkClaudeAuth,
  findBinary,
  signInClaude,
  signOutClaude,
} from './auth';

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

describe('findBinary', () => {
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
    expect(auth).toEqual({ status: 'signed-out' });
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
    expect(signedOut).toEqual({ status: 'signed-out' });
    expect(calls[2]).toEqual(['auth', 'logout']);
    expect(existsSync(path.join(claudeConfigDir, 'session.json'))).toBe(false);
    expect(existsSync(path.join(parent, 'config.json'))).toBe(true);
  });
});
