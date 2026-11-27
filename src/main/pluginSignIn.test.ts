import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  type RemoteServer,
  SIGN_IN_TOOL,
  checkRemote,
  proxyServer,
} from './pluginProxy';
import { type Cipher, SignInStore, StoredLogin, signIn } from './pluginSignIn';

// Stands in for the Mac's keychain: reversible, but not plain text.
const cipher: Cipher = {
  available: () => true,
  encrypt: (text) =>
    Buffer.from(Buffer.from(text, 'utf8').map((b) => b ^ 0x5a)),
  decrypt: (data) => Buffer.from(data.map((b) => b ^ 0x5a)).toString('utf8'),
};

// A small online server like JobAgento's: OAuth discovery, client
// registration, PKCE sign-in and refresh, and an MCP endpoint with one tool
// that needs a valid token.
async function fakeServer() {
  const calls = { register: 0, token: 0, refresh: 0 };
  const valid = new Set<string>();
  let base = '';
  let challenge = '';
  let issued = 0;
  const issue = () => {
    issued += 1;
    const access = `access-${issued}`;
    valid.add(access);
    return {
      access_token: access,
      refresh_token: `refresh-${issued}`,
      token_type: 'bearer',
      expires_in: 3600,
    };
  };
  const json = (res: http.ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  const readBody = (req: http.IncomingMessage) =>
    new Promise<string>((resolve) => {
      let text = '';
      req.on('data', (c) => (text += c));
      req.on('end', () => resolve(text));
    });
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', base);
    if (url.pathname.startsWith('/.well-known/oauth-protected-resource'))
      return json(res, 200, {
        resource: `${base}/mcp`,
        authorization_servers: [base],
        scopes_supported: ['jobs'],
      });
    if (url.pathname === '/.well-known/oauth-authorization-server')
      return json(res, 200, {
        issuer: base,
        authorization_endpoint: `${base}/authorize`,
        token_endpoint: `${base}/token`,
        registration_endpoint: `${base}/register`,
        response_types_supported: ['code'],
        grant_types_supported: ['authorization_code', 'refresh_token'],
        code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: ['none'],
      });
    if (url.pathname === '/register') {
      calls.register += 1;
      const meta = JSON.parse(await readBody(req));
      return json(res, 201, { ...meta, client_id: `client-${calls.register}` });
    }
    if (url.pathname === '/token') {
      const form = new URLSearchParams(await readBody(req));
      if (form.get('grant_type') === 'authorization_code') {
        calls.token += 1;
        const verifier = form.get('code_verifier') ?? '';
        const hashed = createHash('sha256')
          .update(verifier)
          .digest('base64url');
        if (form.get('code') !== 'the-code' || hashed !== challenge)
          return json(res, 400, { error: 'invalid_grant' });
        return json(res, 200, issue());
      }
      if (form.get('grant_type') === 'refresh_token') {
        calls.refresh += 1;
        if (!/^refresh-\d+$/.test(form.get('refresh_token') ?? ''))
          return json(res, 400, { error: 'invalid_grant' });
        return json(res, 200, issue());
      }
      return json(res, 400, { error: 'unsupported_grant_type' });
    }
    if (url.pathname === '/mcp') {
      const token = (req.headers.authorization ?? '').replace(/^Bearer /, '');
      if (!valid.has(token)) {
        res.writeHead(401, {
          'www-authenticate': `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource/mcp"`,
        });
        res.end();
        return;
      }
      const mcp = new McpServer({ name: 'jobs', version: '1.0.0' });
      mcp.registerTool(
        'get_rules',
        { description: 'The rules.', inputSchema: { job: z.string() } },
        async ({ job }) => ({
          content: [
            {
              type: 'text',
              text: `rules for ${job} (${req.headers['x-key']})`,
            },
          ],
        }),
      );
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
      });
      await mcp.connect(transport);
      const body =
        req.method === 'POST' ? JSON.parse(await readBody(req)) : undefined;
      await transport.handleRequest(req, res, body);
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    base,
    calls,
    expireAll: () => valid.clear(),
    setChallenge: (c: string) => (challenge = c),
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

let dir: string;
let fake: Awaited<ReturnType<typeof fakeServer>>;
let store: SignInStore;
let remote: RemoteServer;
const KEY = 'jobs@shop jobs';

beforeEach(async () => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'vo-signin-'));
  fake = await fakeServer();
  store = new SignInStore(path.join(dir, 'sign-ins.json'), cipher);
  remote = {
    key: 'plugin_jobs_jobs',
    signInKey: KEY,
    label: 'Jobs (jobs)',
    type: 'http',
    url: `${fake.base}/mcp`,
    headers: { 'X-Key': 'from-settings' },
  };
});

afterEach(async () => {
  await fake.close();
  rmSync(dir, { recursive: true, force: true });
});

// The browser: follows the sign-in page straight back to the app, as the
// server would after the user signed in.
function browser(state?: (s: string) => string) {
  const opened: URL[] = [];
  const open = async (url: URL) => {
    opened.push(url);
    fake.setChallenge(url.searchParams.get('code_challenge') ?? '');
    const back = new URL(url.searchParams.get('redirect_uri') ?? '');
    const given = url.searchParams.get('state') ?? '';
    if (state) {
      // A stray page first, with the wrong state: refused, still waiting.
      const stray = new URL(back);
      stray.searchParams.set('code', 'the-code');
      stray.searchParams.set('state', state(given));
      const refused = await fetch(stray);
      expect(refused.status).toBe(400);
    }
    back.searchParams.set('code', 'the-code');
    back.searchParams.set('state', given);
    setTimeout(() => void fetch(back), 10);
  };
  return { opened, open };
}

// An agent's view of the proxied server, connected in memory.
async function agentClient() {
  const proxy = proxyServer(
    remote,
    new StoredLogin(store, KEY, remote.url, remote.label),
  );
  const [a, b] = InMemoryTransport.createLinkedPair();
  await proxy.instance.connect(b);
  const client = new Client({ name: 'agent', version: '1' });
  await client.connect(a);
  return client;
}

describe('signing in to a plugin’s online server', () => {
  it('signs in in the browser and keeps the login encrypted', async () => {
    const { opened, open } = browser((s) => `${s}-not`);
    await signIn(store, KEY, remote.url, remote.label, open);
    expect(opened).toHaveLength(1);
    const page = opened[0];
    expect(page.origin + page.pathname).toBe(`${fake.base}/authorize`);
    expect(page.searchParams.get('code_challenge_method')).toBe('S256');
    expect(page.searchParams.get('redirect_uri')).toMatch(
      /^http:\/\/localhost:\d+\/callback$/,
    );
    expect(page.searchParams.get('scope')).toBe('jobs');
    expect(store.signedIn(KEY, remote.url)).toBe(true);
    // On disk: no token in plain text, readable only by the user.
    const file = path.join(dir, 'sign-ins.json');
    expect(readFileSync(file, 'utf8')).not.toContain('access-');
    expect(statSync(file).mode & 0o777).toBe(0o600);
    // Read back by a new store (the app restarted).
    const again = new SignInStore(file, cipher);
    expect(again.signedIn(KEY, remote.url)).toBe(true);
    // Another address is another server: not signed in there.
    expect(again.signedIn(KEY, `${fake.base}/other`)).toBe(false);
  });

  it('lets an agent use the server through the app, with the login and the plugin’s key added', async () => {
    await signIn(store, KEY, remote.url, remote.label, browser().open);
    const client = await agentClient();
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toEqual(['get_rules']);
    const result = await client.callTool({
      name: 'get_rules',
      arguments: { job: 'j1' },
    });
    expect(result.content).toEqual([
      { type: 'text', text: 'rules for j1 (from-settings)' },
    ]);
    await client.close();
  });

  it('refreshes a login that ran out, without the user', async () => {
    await signIn(store, KEY, remote.url, remote.label, browser().open);
    fake.expireAll();
    const client = await agentClient();
    expect((await client.listTools()).tools.map((t) => t.name)).toEqual([
      'get_rules',
    ]);
    expect(fake.calls.refresh).toBe(1);
    expect(store.get(KEY, remote.url)?.tokens?.access_token).toBe('access-2');
    await client.close();
  });

  it('never signs in for an agent: it sees one tool saying how to sign in', async () => {
    const client = await agentClient();
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toEqual([SIGN_IN_TOOL]);
    expect(tools[0].description).toContain(
      'sign in from the Plugins view in the ClaudeGentic app',
    );
    const result = await client.callTool({ name: SIGN_IN_TOOL, arguments: {} });
    expect(result.isError).toBe(true);
    // Nothing was registered or asked for on the user's behalf.
    expect(fake.calls).toEqual({ register: 0, token: 0, refresh: 0 });
    await client.close();
  });

  it('tells signed out from a login that can no longer be refreshed', async () => {
    await signIn(store, KEY, remote.url, remote.label, browser().open);
    const login = () => new StoredLogin(store, KEY, remote.url, remote.label);
    expect(await checkRemote(remote, login())).toEqual({
      status: 'connected',
      tools: 1,
    });
    // Signed out: the server's tools aren't reachable.
    store.forget(KEY, 'tokens');
    expect(await checkRemote(remote, login())).toEqual({
      status: 'needs-sign-in',
    });
    store.forget(KEY);
    expect(await checkRemote(remote, login())).toEqual({
      status: 'needs-sign-in',
    });
    expect(fake.calls.register).toBe(1);
  });

  it('opens only a web page, never a file or an app link', async () => {
    const login = new StoredLogin(store, KEY, remote.url, remote.label, {
      redirectUrl: 'http://localhost:1/callback',
      state: 's',
      open: () => {
        throw new Error('opened');
      },
    });
    for (const bad of [
      'file:///etc/passwd',
      'javascript:alert(1)',
      'http://evil.example/x',
    ])
      await expect(login.redirectToAuthorization(new URL(bad))).rejects.toThrow(
        "isn't https",
      );
    await expect(
      login.redirectToAuthorization(new URL('https://ok.example/authorize')),
    ).rejects.toThrow('opened');
  });

  it('keeps nothing when the keychain is not available', async () => {
    const locked = new SignInStore(path.join(dir, 'locked.json'), {
      ...cipher,
      available: () => false,
    });
    expect(() =>
      locked.update(KEY, remote.url, {
        tokens: { access_token: 'x', token_type: 'bearer' },
      }),
    ).toThrow("keychain isn't available");
  });

  // The keychain key follows the app's name, so a sign-in kept before the
  // app was renamed can't be read any more: signed out, quietly, once.
  it('treats a sign-in it can no longer decrypt as signed out', () => {
    const file = path.join(dir, 'old.json');
    new SignInStore(file, cipher).update(KEY, remote.url, {
      tokens: { access_token: 'old', token_type: 'bearer' },
    });
    let reads = 0;
    const renamed = new SignInStore(file, {
      ...cipher,
      decrypt: () => {
        reads += 1;
        throw new Error('Error while decrypting the ciphertext');
      },
    });
    for (let i = 0; i < 3; i++) {
      expect(renamed.signedIn(KEY, remote.url)).toBe(false);
      expect(renamed.get(KEY, remote.url)).toBeUndefined();
    }
    expect(reads).toBe(1);
    // Signing in again replaces the old file.
    renamed.update(KEY, remote.url, {
      tokens: { access_token: 'new', token_type: 'bearer' },
    });
    expect(
      new SignInStore(file, cipher).get(KEY, remote.url)?.tokens?.access_token,
    ).toBe('new');
  });
});
