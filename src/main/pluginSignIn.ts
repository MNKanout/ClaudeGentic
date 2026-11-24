// Signing in to a plugin's online tool server (JobAgento's own, say), the
// way Claude Code's /mcp does: the standard OAuth flow with PKCE. The app
// opens the sign-in page in the user's browser, which comes back to a
// one-time address on this Mac (127.0.0.1 / ::1, a random port).
//
// Where the login lives: only here, in the app's main process, and on disk
// encrypted with the Mac's keychain (Electron's safeStorage) in the app's
// own folder, which agents can't read. Never in the window, an agent's
// environment or a command line: agents reach the server through the app
// (pluginProxy.ts), which adds the token to each request itself.
//
// Only a click starts a sign-in (main.ts): an agent whose login has run out
// gets "not signed in", never a browser window.
import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  type OAuthClientProvider,
  auth,
} from '@modelcontextprotocol/sdk/client/auth.js';
import type {
  OAuthClientInformationMixed,
  OAuthClientMetadata,
  OAuthTokens,
} from '@modelcontextprotocol/sdk/shared/auth.js';

// Encrypts what's written to disk (Electron's safeStorage in the app).
export type Cipher = {
  available(): boolean;
  encrypt(text: string): Buffer;
  decrypt(data: Buffer): string;
};

type Entry = {
  // The server's address when signed in: a new address is a new sign-in.
  url: string;
  client?: OAuthClientInformationMixed;
  tokens?: OAuthTokens;
};

// The sign-ins, by server key ("jobagento@jobagento jobagento": the
// plugin's id and the server's name). Read once, written on every change.
export class SignInStore {
  private entries: Record<string, Entry> | undefined;

  constructor(
    private file: string,
    private cipher: Cipher,
  ) {}

  private load(): Record<string, Entry> {
    if (this.entries) return this.entries;
    this.entries = {};
    try {
      if (existsSync(this.file) && this.cipher.available()) {
        const saved = JSON.parse(readFileSync(this.file, 'utf8')) as {
          data?: string;
        };
        if (typeof saved.data === 'string') {
          const parsed: unknown = JSON.parse(
            this.cipher.decrypt(Buffer.from(saved.data, 'base64')),
          );
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed))
            this.entries = parsed as Record<string, Entry>;
        }
      }
    } catch {
      // Unreadable (another Mac's keychain, a damaged file): signed out.
    }
    return this.entries;
  }

  private save(): void {
    if (!this.cipher.available())
      throw new Error(
        "The Mac's keychain isn't available, so the sign-in can't be kept safely.",
      );
    const data = this.cipher
      .encrypt(JSON.stringify(this.load()))
      .toString('base64');
    const temp = `${this.file}.${process.pid}.tmp`;
    writeFileSync(temp, JSON.stringify({ version: 1, data }), { mode: 0o600 });
    chmodSync(temp, 0o600);
    renameSync(temp, this.file);
  }

  get(key: string, url: string): Entry | undefined {
    const entry = this.load()[key];
    return entry?.url === url ? entry : undefined;
  }

  update(key: string, url: string, change: Partial<Omit<Entry, 'url'>>): void {
    const entries = this.load();
    const before = entries[key]?.url === url ? entries[key] : { url };
    entries[key] = { ...before, ...change, url };
    this.save();
  }

  // Forget part of a sign-in (or all of it).
  forget(key: string, what: 'all' | 'tokens' | 'client' = 'all'): void {
    const entries = this.load();
    if (!entries[key]) return;
    if (what === 'all') delete entries[key];
    else delete entries[key][what];
    this.save();
  }

  signedIn(key: string, url: string): boolean {
    return Boolean(this.get(key, url)?.tokens?.access_token);
  }
}

// The app isn't signed in (or its sign-in ran out) and only the user can
// sign in again.
export class NeedsSignIn extends Error {
  constructor(server: string) {
    super(
      `Not signed in to ${server}. The user can sign in from the Plugins view in the Voice Orchestrator app.`,
    );
    this.name = 'NeedsSignIn';
  }
}

const CLIENT_NAME = 'Voice Orchestrator';

// The login of one server, as the MCP library uses it. Without
// `interactive` (agents' connections) it only uses and refreshes a saved
// login: with none, or one that can't be refreshed, it throws NeedsSignIn
// and never registers with the server or opens a page.
export class StoredLogin implements OAuthClientProvider {
  private verifier?: string;

  constructor(
    private store: SignInStore,
    private key: string,
    private url: string,
    private label: string,
    private interactive?: {
      redirectUrl: string;
      state: string;
      open: (url: URL) => void | Promise<void>;
    },
  ) {}

  get redirectUrl(): string {
    // Agents' connections: the saved client's own address (the library
    // then refreshes a login instead of trying a non-interactive grant).
    if (this.interactive) return this.interactive.redirectUrl;
    const client = this.store.get(this.key, this.url)?.client as
      | { redirect_uris?: string[] }
      | undefined;
    return client?.redirect_uris?.[0] ?? 'http://localhost/callback';
  }

  get clientMetadata(): OAuthClientMetadata {
    return {
      client_name: CLIENT_NAME,
      redirect_uris: this.interactive ? [this.interactive.redirectUrl] : [],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    };
  }

  state(): string {
    return this.interactive?.state ?? '';
  }

  clientInformation(): OAuthClientInformationMixed | undefined {
    const client = this.store.get(this.key, this.url)?.client;
    // Registering is part of signing in, which only the user starts.
    if (!client && !this.interactive) throw new NeedsSignIn(this.label);
    // A sign-in comes back to a new port each time: a client registered
    // for another one would be refused, so it registers again.
    if (client && this.interactive) {
      const uris = (client as { redirect_uris?: string[] }).redirect_uris;
      if (!uris?.includes(this.interactive.redirectUrl)) return undefined;
    }
    return client;
  }

  saveClientInformation(client: OAuthClientInformationMixed): void {
    this.store.update(this.key, this.url, { client });
  }

  tokens(): OAuthTokens | undefined {
    return this.store.get(this.key, this.url)?.tokens;
  }

  saveTokens(tokens: OAuthTokens): void {
    this.store.update(this.key, this.url, { tokens });
  }

  async redirectToAuthorization(authorizationUrl: URL): Promise<void> {
    if (!this.interactive) throw new NeedsSignIn(this.label);
    // Only a real web page (or one on this Mac): never a file, an app link
    // or a script.
    const local = ['localhost', '127.0.0.1', '[::1]'].includes(
      authorizationUrl.hostname,
    );
    if (
      authorizationUrl.protocol !== 'https:' &&
      !(authorizationUrl.protocol === 'http:' && local)
    )
      throw new Error(
        `${this.label} asked to sign in at an address that isn't https.`,
      );
    await this.interactive.open(authorizationUrl);
  }

  saveCodeVerifier(verifier: string): void {
    this.verifier = verifier;
  }

  codeVerifier(): string {
    if (!this.verifier) throw new Error('No sign-in in progress.');
    return this.verifier;
  }

  invalidateCredentials(
    scope: 'all' | 'client' | 'tokens' | 'verifier' | 'discovery',
  ): void {
    if (scope === 'verifier') this.verifier = undefined;
    else if (scope === 'tokens' || scope === 'client')
      this.store.forget(this.key, scope);
    else if (scope === 'all') this.store.forget(this.key);
  }
}

const SIGN_IN_MS = 5 * 60_000;

const PAGE = (title: string, text: string) =>
  `<!doctype html><meta charset="utf-8"><title>${title}</title><body style="font:16px system-ui;margin:15vh auto;max-width:420px;text-align:center"><h1 style="font-size:20px">${title}</h1><p>${text}</p></body>`;

// The one-time address the browser comes back to: the first request to
// /callback with this sign-in's `state` ends it. Listens on this Mac only.
async function callbackServer(expected: string): Promise<{
  port: number;
  code: () => Promise<string>;
  close: () => void;
}> {
  let settle: (result: {
    code?: string;
    error?: string;
    state?: string;
  }) => void = () => {};
  const arrived = new Promise<{
    code?: string;
    error?: string;
    state?: string;
  }>((resolve) => (settle = resolve));
  const handler: http.RequestListener = (req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (req.method !== 'GET' || url.pathname !== '/callback') {
      res.writeHead(404).end();
      return;
    }
    const state = url.searchParams.get('state') ?? '';
    if (!expected || state !== expected) {
      res.writeHead(400, { 'content-type': 'text/html' });
      res.end(
        PAGE(
          'Sign-in not accepted',
          'This page doesn’t match the sign-in the app started.',
        ),
      );
      return;
    }
    const code = url.searchParams.get('code') ?? undefined;
    const error = url.searchParams.get('error') ?? undefined;
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(
      code
        ? PAGE(
            'Signed in',
            'You can close this tab and go back to Voice Orchestrator.',
          )
        : PAGE('Sign-in stopped', 'You can close this tab.'),
    );
    settle({ code, error: code ? undefined : (error ?? 'no code'), state });
  };
  const v4 = http.createServer(handler);
  await new Promise<void>((resolve, reject) => {
    v4.once('error', reject);
    v4.listen(0, '127.0.0.1', () => resolve());
  });
  const port = (v4.address() as AddressInfo).port;
  // "localhost" may reach this Mac over IPv6 first: answer there too.
  const v6 = http.createServer(handler);
  await new Promise<void>((resolve) => {
    v6.once('error', () => resolve());
    v6.listen(port, '::1', () => resolve());
  });
  const close = () => {
    v4.close();
    v6.close();
    settle({ error: 'closed' });
  };
  return {
    port,
    close,
    code: async () => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const late = new Promise<{ error: string }>((resolve) => {
        timer = setTimeout(() => resolve({ error: 'timeout' }), SIGN_IN_MS);
      });
      const result = await Promise.race([arrived, late]);
      clearTimeout(timer);
      if ('code' in result && result.code) return result.code;
      throw new Error(
        result.error === 'timeout'
          ? 'The sign-in took too long. Try again.'
          : result.error === 'closed'
            ? 'The sign-in was cancelled.'
            : `The sign-in didn't finish (${result.error}).`,
      );
    },
  };
}

// Sign in to the server at `url`: opens its sign-in page with `open` and
// waits for the browser to come back. Resolves once the login is saved.
export async function signIn(
  store: SignInStore,
  key: string,
  url: string,
  label: string,
  open: (url: URL) => void | Promise<void>,
  options: {
    fetchFn?: typeof fetch;
    onStart?: (cancel: () => void) => void;
  } = {},
): Promise<void> {
  const state = randomBytes(16).toString('hex');
  const server = await callbackServer(state);
  options.onStart?.(server.close);
  try {
    const login = new StoredLogin(store, key, url, label, {
      redirectUrl: `http://localhost:${server.port}/callback`,
      state,
      open,
    });
    // A fresh sign-in: the old login (if any) is replaced.
    store.forget(key, 'tokens');
    const first = await auth(login, {
      serverUrl: url,
      fetchFn: options.fetchFn,
    });
    if (first === 'AUTHORIZED') return;
    const code = await server.code();
    const second = await auth(login, {
      serverUrl: url,
      authorizationCode: code,
      fetchFn: options.fetchFn,
    });
    if (second !== 'AUTHORIZED') throw new Error('The sign-in didn’t finish.');
  } finally {
    server.close();
  }
}
