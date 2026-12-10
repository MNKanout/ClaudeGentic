import { mkdtempSync, rmSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  LOCAL_TOKEN,
  MANAGED_SETTINGS,
  checkAccount,
  cleanEnv,
  commandLine,
  commandMessage,
  fetchLocalModels,
  isLoopbackUrl,
  localModelEnv,
  paidSettings,
  settingsFiles,
  userMessage,
  withClaudeCodePath,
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

  it.each([
    ['HTTPS_PROXY', 'http://proxy.example.com:8080'],
    ['http_proxy', 'http://proxy.example.com:8080'],
    ['ALL_PROXY', 'socks5://proxy.example.com'],
    ['NO_PROXY', 'example.com'],
    ['CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC', '0'],
    ['DISABLE_TELEMETRY', ''],
    ['DO_NOT_TRACK', 'false'],
  ])(
    'refuses %s in "env" for a local session, and only for one',
    (name, value) => {
      const read = reader({ s: JSON.stringify({ env: { [name]: value } }) });
      const reason = paidSettings(['s'], read, { local: true })!;
      expect(reason).toContain(name);
      expect(reason).toContain('off this Mac');
      expect(paidSettings(['s'], read)).toBeUndefined();
    },
  );

  it('lets a local session keep its own traffic off, as it is', () => {
    const read = reader({
      s: JSON.stringify({
        env: { DISABLE_TELEMETRY: '1', NODE_ENV: 'dev', toString: 'x' },
      }),
    });
    expect(paidSettings(['s'], read, { local: true })).toBeUndefined();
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

describe('local models: this Mac only, dummy token only', () => {
  it.each([
    'http://localhost:1234',
    'http://localhost',
    'https://localhost:8443/',
    'http://127.0.0.1:1234',
    'http://[::1]:1234',
    'http://LOCALHOST:1234',
  ])('allows %s', (url) => {
    expect(isLoopbackUrl(url)).toBe(true);
  });

  it.each([
    'http://localhost.evil.com:1234',
    'http://127.0.0.1.nip.io:1234',
    'http://localhost@evil.com',
    'http://localhost:1234@evil.com',
    'http://evil.com#@localhost',
    'http://evil.com\\@localhost',
    'http://evil.com?localhost',
    'http://user:pass@localhost:1234',
    'http://user@127.0.0.1:1234',
    'http://0.0.0.0:1234',
    'http://192.168.1.10:1234',
    'http://10.0.0.2:1234',
    'https://api.anthropic.com',
    'http://localhost.:1234',
    'file:///etc/passwd',
    'ftp://localhost',
    'localhost:1234',
    '',
  ])('refuses %s', (url) => {
    expect(isLoopbackUrl(url)).toBe(false);
  });

  it('adds only the endpoint, the dummy token, the model for every role, its context and no traffic off this Mac', () => {
    const base = cleanEnv({
      PATH: '/usr/bin',
      ANTHROPIC_API_KEY: 'sk-ant-real',
      ANTHROPIC_AUTH_TOKEN: 'real-token',
      ANTHROPIC_BASE_URL: 'https://gateway.example.com',
      CLAUDE_CODE_OAUTH_TOKEN: 'oauth',
      // A proxy would read the plain-http requests to LM Studio.
      HTTPS_PROXY: 'http://proxy.example.com:8080',
      http_proxy: 'http://proxy.example.com:8080',
      ALL_PROXY: 'socks5://proxy.example.com',
      NO_PROXY: 'example.com',
    });
    const env = localModelEnv(base, {
      url: 'http://localhost:1234',
      model: 'ibm/granite-4.2-8b',
    });
    expect(env).toEqual({
      PATH: '/usr/bin',
      ANTHROPIC_BASE_URL: 'http://localhost:1234',
      ANTHROPIC_AUTH_TOKEN: LOCAL_TOKEN,
      ANTHROPIC_DEFAULT_OPUS_MODEL: 'ibm/granite-4.2-8b',
      ANTHROPIC_DEFAULT_SONNET_MODEL: 'ibm/granite-4.2-8b',
      ANTHROPIC_DEFAULT_HAIKU_MODEL: 'ibm/granite-4.2-8b',
      ANTHROPIC_SMALL_FAST_MODEL: 'ibm/granite-4.2-8b',
      CLAUDE_CODE_SUBAGENT_MODEL: 'ibm/granite-4.2-8b',
      // Claude Code doesn't know the model: without these it assumes a
      // million tokens and never compacts before LM Studio refuses.
      CLAUDE_CODE_MAX_CONTEXT_TOKENS: '65536',
      CLAUDE_CODE_MAX_OUTPUT_TOKENS: '4096',
      // Straight to LM Studio, never through a proxy.
      NO_PROXY: '*',
      no_proxy: '*',
      // Claude Code's usage events, error reports and feature flags go to
      // Anthropic's hosts whatever the base URL: kept off.
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      DISABLE_TELEMETRY: '1',
      DISABLE_ERROR_REPORTING: '1',
      DO_NOT_TRACK: '1',
    });
    expect(LOCAL_TOKEN).toBe('lmstudio');
  });

  it('tells Claude Code the context the model is loaded with, never under 64k', () => {
    const context = (loaded?: number) =>
      localModelEnv(
        {},
        { url: 'http://localhost:1234', model: 'qwen', context: loaded },
      ).CLAUDE_CODE_MAX_CONTEXT_TOKENS;
    expect(context(131_072)).toBe('131072');
    expect(context(32_768)).toBe('65536');
    expect(context(undefined)).toBe('65536');
    expect(context(70_000.5)).toBe('65536');
    expect(context(50_000_000)).toBe('1000000');
  });

  it('throws for an endpoint off this Mac or a bad model id', () => {
    expect(() =>
      localModelEnv({}, { url: 'http://192.168.1.10:1234', model: 'qwen' }),
    ).toThrow('this Mac');
    expect(() =>
      localModelEnv({}, { url: 'https://api.anthropic.com', model: 'qwen' }),
    ).toThrow('this Mac');
    expect(() =>
      localModelEnv({}, { url: 'http://localhost:1234', model: '-rm -rf' }),
    ).toThrow('not a local model id');
  });

  const session = (info: Record<string, unknown>) => ({
    accountInfo: async () => info as never,
  });
  // What accountInfo() reported with localModelEnv's variables
  // (scripts/local-model-probe.mjs).
  const probed = {
    apiProvider: 'firstParty',
    tokenSource: 'ANTHROPIC_AUTH_TOKEN',
  };

  it('accepts the dummy token for a local lead only', async () => {
    expect(
      await checkAccount(session(probed), 1000, { local: true }),
    ).toBeUndefined();
    // Without `local` the same answer has no plan: refused.
    expect(await checkAccount(session(probed))).toContain('claude auth login');
  });

  it('still refuses real keys, other providers and the Max token for a local lead', async () => {
    for (const apiKeySource of ['ANTHROPIC_API_KEY', 'apiKeyHelper', 'user'])
      expect(
        await checkAccount(session({ ...probed, apiKeySource }), 1000, {
          local: true,
        }),
      ).toContain('API key');
    expect(
      await checkAccount(session({ ...probed, apiProvider: 'bedrock' }), 1000, {
        local: true,
      }),
    ).toContain('bedrock');
    // The Max login's own token would be sent to the local server.
    expect(
      await checkAccount(
        session({
          apiProvider: 'firstParty',
          tokenSource: 'claude.ai',
          subscriptionType: 'max',
        }),
        1000,
        { local: true },
      ),
    ).toContain('instead of the local token');
    expect(await checkAccount(session({}), 1000, { local: true })).toContain(
      'instead of the local token',
    );
  });

  it("lists the local chat models, from this Mac only, with LM Studio's loaded state", async () => {
    const calls: [string, RequestInit | undefined][] = [];
    const fetchFn = (async (url: string, init?: RequestInit) => {
      calls.push([url, init]);
      return new Response(
        JSON.stringify({
          data: [
            {
              id: 'ibm/granite-4.2-8b',
              type: 'llm',
              state: 'loaded',
              loaded_context_length: 32768,
            },
            { id: 'qwen3.5-9b@q4_k_m', type: 'vlm', state: 'not-loaded' },
            { id: 'nomic-text', type: 'embeddings', state: 'not-loaded' },
            { id: 'text-embedding-nomic-embed-text-v1.5' },
            { id: 'bad id' },
            { nope: 1 },
          ],
        }),
      );
    }) as typeof fetch;
    expect(await fetchLocalModels('http://localhost:1234/', fetchFn)).toEqual([
      { id: 'ibm/granite-4.2-8b', loaded: true, context: 32768 },
      { id: 'qwen3.5-9b@q4_k_m', loaded: false },
    ]);
    expect(calls[0][0]).toBe('http://localhost:1234/api/v0/models');
    expect(calls[0][1]?.redirect).toBe('error');
    await expect(
      fetchLocalModels('http://192.168.1.10:1234', fetchFn),
    ).rejects.toThrow('not on this Mac');
    expect(calls).toHaveLength(1);
  });

  it("lists another server's models from the standard list, ids only", async () => {
    const calls: string[] = [];
    const fetchFn = (async (url: string) => {
      calls.push(url);
      return url.endsWith('/api/v0/models')
        ? new Response('not found', { status: 404 })
        : new Response(JSON.stringify({ data: [{ id: 'qwen' }] }));
    }) as typeof fetch;
    expect(await fetchLocalModels('http://localhost:1234', fetchFn)).toEqual([
      { id: 'qwen' },
    ]);
    expect(calls).toEqual([
      'http://localhost:1234/api/v0/models',
      'http://localhost:1234/v1/models',
    ]);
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

describe('withClaudeCodePath', () => {
  const echo = (params: { options: object }) => params;

  it('adds the located executable to the options', () => {
    const run = withClaudeCodePath(echo, () => '/opt/homebrew/bin/claude');
    expect(run({ options: { model: 'x' } })).toEqual({
      options: {
        model: 'x',
        pathToClaudeCodeExecutable: '/opt/homebrew/bin/claude',
      },
    });
  });

  it('leaves the options alone when nothing is found', () => {
    const params = { options: { model: 'x' } };
    expect(withClaudeCodePath(echo, () => undefined)(params)).toBe(params);
  });
});
