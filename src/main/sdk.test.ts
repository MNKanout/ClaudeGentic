import { mkdtempSync, rmSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  MANAGED_SETTINGS,
  checkAccount,
  cleanEnv,
  commandLine,
  commandMessage,
  paidSettings,
  settingsFiles,
  userMessage,
} from './sdk';

// Settings files as text, by name; the rest don't exist.
const reader = (files: Record<string, string>) => (file: string) => {
  if (!(file in files)) throw new Error('ENOENT');
  return files[file];
};

describe('paidSettings', () => {
  it('finds nothing in plain settings, missing or empty files', () => {
    const read = reader({
      a: JSON.stringify({
        permissions: { deny: ['Bash(rm:*)'] },
        env: { CLAUDE_CODE_MAX_OUTPUT_TOKENS: '8000', NODE_ENV: 'dev' },
      }),
      b: '',
      c: '﻿{}',
    });
    expect(paidSettings(['a', 'b', 'c', 'missing'], read)).toBeUndefined();
  });

  it.each([
    'apiKeyHelper',
    'awsAuthRefresh',
    'awsCredentialExport',
    'gcpAuthRefresh',
  ])('refuses a settings file that sets %s', (key) => {
    const read = reader({ s: JSON.stringify({ [key]: '/bin/echo secret' }) });
    const reason = paidSettings(['s'], read)!;
    expect(reason).toContain(`"${key}"`);
    // Only the key name is reported, never its value.
    expect(reason).not.toContain('secret');
  });

  it.each([
    'ANTHROPIC_BASE_URL',
    'ANTHROPIC_AUTH_TOKEN',
    'ANTHROPIC_API_KEY',
    'CLAUDE_CODE_USE_BEDROCK',
    'CLAUDE_CODE_USE_VERTEX',
    'CLAUDE_CODE_USE_FOUNDRY',
    'CLAUDE_CONFIG_DIR',
    'CLAUDE_CODE_OAUTH_TOKEN',
    'AWS_BEARER_TOKEN_BEDROCK',
  ])('refuses an "env" block that sets %s', (name) => {
    const read = reader({ s: JSON.stringify({ env: { [name]: 'x-value' } }) });
    const reason = paidSettings(['s'], read)!;
    expect(reason).toContain(name);
    expect(reason).not.toContain('x-value');
  });

  it('refuses a file it cannot parse (fails closed) without quoting it', () => {
    const read = reader({ s: '{"apiKeyHelper": "sk-secret' });
    const reason = paidSettings(['s'], read)!;
    expect(reason).toContain('not valid JSON');
    expect(reason).not.toContain('sk-secret');
  });

  it('checks managed, user, project and local settings for an agent', () => {
    expect(settingsFiles('/dev/billing', '/home/u')).toEqual([
      MANAGED_SETTINGS,
      '/home/u/.claude/settings.json',
      '/dev/billing/.claude/settings.json',
      '/dev/billing/.claude/settings.local.json',
    ]);
    // The orchestrator loads no settings files: only managed ones apply.
    expect(settingsFiles(undefined, '/home/u')).toEqual([MANAGED_SETTINGS]);
    // Standalone CLAUDE_CONFIG_DIR checks the isolated settings.json even with no cwd.
    expect(settingsFiles(undefined, '/home/u', '/app/claude')).toEqual([
      MANAGED_SETTINGS,
      '/app/claude/settings.json',
    ]);
    expect(settingsFiles('/dev/billing', '/home/u', '/app/claude')).toEqual([
      MANAGED_SETTINGS,
      '/app/claude/settings.json',
      '/dev/billing/.claude/settings.json',
      '/dev/billing/.claude/settings.local.json',
    ]);
  });

  it('cleanEnv strips Anthropic, Claude, Gemini and Google API keys and sets CLAUDE_CONFIG_DIR', () => {
    const dir = path.join(
      mkdtempSync(path.join(os.tmpdir(), 'vo-sdk-env-')),
      'claude',
    );
    try {
      const env = cleanEnv(
        {
          PATH: '/usr/bin',
          ANTHROPIC_API_KEY: 'sk-ant',
          CLAUDE_CODE_OAUTH_TOKEN: 'tok',
          GEMINI_API_KEY: 'gem',
          GOOGLE_API_KEY: 'goog',
          GOOGLE_GENAI_USE_VERTEXAI: 'true',
          AWS_BEARER_TOKEN_BEDROCK: 'bed',
          GOOGLE_APPLICATION_CREDENTIALS: '/tmp/creds.json',
          GOOGLE_CLOUD_PROJECT: 'proj',
          GOOGLE_CLOUD_LOCATION: 'us-central1',
          KEEP_ME: '1',
        },
        { claudeConfigDir: dir },
      );
      expect(env).toEqual({
        PATH: '/usr/bin',
        KEEP_ME: '1',
        CLAUDE_CONFIG_DIR: dir,
      });
      expect(statSync(dir).mode & 0o777).toBe(0o700);
    } finally {
      rmSync(path.dirname(dir), { recursive: true, force: true });
    }
  });

  it('cleanEnv without claudeConfigDir strips inherited CLAUDE_CONFIG_DIR and does not set it', () => {
    const env = cleanEnv({
      PATH: '/usr/bin',
      CLAUDE_CONFIG_DIR: '/Users/me/.claude',
      CLAUDE_CODE_USE_BEDROCK: '1',
      KEEP: 'yes',
    });
    expect(env).toEqual({ PATH: '/usr/bin', KEEP: 'yes' });
    expect('CLAUDE_CONFIG_DIR' in env).toBe(false);
  });
});

describe('checkAccount', () => {
  const session = (info: Record<string, unknown>) => ({
    accountInfo: async () => info as never,
  });

  it('accepts the Max login on Anthropic itself', async () => {
    expect(
      await checkAccount(
        session({ subscriptionType: 'Claude Max', apiProvider: 'firstParty' }),
      ),
    ).toBeUndefined();
    expect(
      await checkAccount(session({ subscriptionType: 'Claude Max' })),
    ).toBeUndefined();
  });

  // What accountInfo() reported for each of these on this Mac (checked
  // without sending anything to a model).
  it('refuses a cloud provider', async () => {
    expect(await checkAccount(session({ apiProvider: 'bedrock' }))).toContain(
      'bedrock',
    );
  });

  it('refuses an API key even with a plan login present', async () => {
    expect(
      await checkAccount(
        session({
          tokenSource: 'claude.ai',
          apiKeySource: 'ANTHROPIC_API_KEY',
          apiProvider: 'firstParty',
        }),
      ),
    ).toContain('API key');
  });

  it('refuses a bearer token or no login (no plan)', async () => {
    expect(
      await checkAccount(
        session({
          tokenSource: 'ANTHROPIC_AUTH_TOKEN',
          apiProvider: 'firstParty',
        }),
      ),
    ).toContain('claude auth login');
    expect(await checkAccount(session({}))).toContain('not signed in');
  });

  it('refuses when Claude Code fails or does not answer', async () => {
    expect(
      await checkAccount({
        accountInfo: async () => {
          throw new Error('process exited');
        },
      }),
    ).toContain('process exited');
    expect(
      await checkAccount({ accountInfo: () => new Promise(() => {}) }, 10),
    ).toContain('did not answer');
  });
});

describe('userMessage never runs a slash command', () => {
  it('marks text that starts with "/" so Claude Code delivers it as written', () => {
    // Verified against the CLI: "/cost" runs the command; the same text
    // with client_composed reaches the model as plain text.
    for (const text of ['/compact', '/add-dir /', '  /config', '\n/mcp'])
      for (const fromHuman of [false, true])
        expect(userMessage(text, fromHuman)).toMatchObject({
          message: { role: 'user', content: text },
          client_composed: true,
        });
  });

  it('leaves other text as it was', () => {
    const plain = userMessage('fix the failing test', false);
    expect(plain).not.toHaveProperty('client_composed');
    expect(plain).not.toHaveProperty('origin');
    expect(userMessage('a/b and /c', true)).toEqual({
      type: 'user',
      message: { role: 'user', content: 'a/b and /c' },
      parent_tool_use_id: null,
      origin: { kind: 'human' },
    });
  });

  it("only commandMessage builds one that runs: the user's own, as typed", () => {
    expect(commandLine('compact', '  keep the plan ')).toBe(
      '/compact keep the plan',
    );
    expect(commandLine('context', '')).toBe('/context');
    const message = commandMessage('/compact');
    expect(message).toEqual({
      type: 'user',
      message: { role: 'user', content: '/compact' },
      parent_tool_use_id: null,
      origin: { kind: 'human' },
    });
    expect(message).not.toHaveProperty('client_composed');
  });
});
