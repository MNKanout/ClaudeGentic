import { describe, expect, it } from 'vitest';
import {
  MANAGED_SETTINGS,
  checkAccount,
  paidSettings,
  settingsFiles,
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
