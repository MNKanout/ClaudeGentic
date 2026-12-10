// Shared helpers for running Claude Agent SDK sessions from the main process.
import { mkdirSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  AccountInfo,
  SDKUserMessage,
} from '@anthropic-ai/claude-agent-sdk';
import type { LocalModelInfo } from '../shared/types';

export type Sdk = typeof import('@anthropic-ai/claude-agent-sdk');

let sdkPromise: Promise<Sdk> | undefined;

// The SDK is ESM-only while the main process is bundled as CommonJS, so it is
// kept external (vite.main.config.mts) and loaded with a dynamic import.
export function loadSdk(): Promise<Sdk> {
  sdkPromise ??= import('@anthropic-ai/claude-agent-sdk');
  return sdkPromise;
}

// A packaged app does not ship the SDK's own copy of Claude Code (it is
// proprietary), so every session runs the user's installed `claude` instead.
// `locate` is asked at each start, so Claude Code installed later is found
// without restarting the app. `locate` returns undefined to let the SDK use
// its own copy, or throws to refuse the start (the app does this when no
// `claude` is installed).
export function withClaudeCodePath<P extends { options: object }, R>(
  queryFn: (params: P) => R,
  locate: () => string | undefined,
): (params: P) => R {
  return (params) => {
    const pathToClaudeCodeExecutable = locate();
    return queryFn(
      pathToClaudeCodeExecutable
        ? {
            ...params,
            options: { ...params.options, pathToClaudeCodeExecutable },
          }
        : params,
    );
  };
}

const STRIPPED_EXACT_ENV = new Set([
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'AWS_BEARER_TOKEN_BEDROCK',
  'GOOGLE_APPLICATION_CREDENTIALS',
  'GOOGLE_CLOUD_PROJECT',
  'GOOGLE_CLOUD_LOCATION',
]);

// Environment for every SDK process. ANTHROPIC_* / GEMINI_API_KEY / GOOGLE_* /
// AWS_BEARER_TOKEN_BEDROCK variables would silently bill a paid API instead of
// the user's subscription, and CLAUDE* variables from a parent Claude Code
// session would borrow its login. When `extra.claudeConfigDir` is given,
// CLAUDE_CONFIG_DIR isolates Claude Code inside the app's own data folder
// instead of ~/.claude.
export function cleanEnv(
  source: NodeJS.ProcessEnv = process.env,
  extra?: { claudeConfigDir?: string },
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(source)) {
    if (value === undefined) continue;
    if (
      key.startsWith('ANTHROPIC_') ||
      key.startsWith('CLAUDE') ||
      key.startsWith('GOOGLE_GENAI_') ||
      STRIPPED_EXACT_ENV.has(key)
    )
      continue;
    env[key] = value;
  }
  if (extra?.claudeConfigDir) {
    mkdirSync(extra.claudeConfigDir, { recursive: true, mode: 0o700 });
    env.CLAUDE_CONFIG_DIR = extra.claudeConfigDir;
  }
  return env;
}

// Build a user message for a streaming-input session. Text typed by the user
// is stamped as human; text relayed by the orchestrator is model-written, so it
// is left unattributed, which the SDK treats conservatively.
//
// It is always plain text, never a slash command: text that starts with "/"
// (the orchestrator's task, a spoken turn, a lead's report) is marked
// client_composed, so Claude Code delivers it as written instead of running
// it. Checked against the CLI: "/cost" runs the command, the same text
// marked so reaches the model. Only commandMessage runs one.
export function userMessage(text: string, fromHuman: boolean): SDKUserMessage {
  return {
    type: 'user',
    message: { role: 'user', content: text },
    parent_tool_use_id: null,
    ...(fromHuman ? { origin: { kind: 'human' } } : {}),
    ...(looksLikeCommand(text) ? { client_composed: true } : {}),
  } as SDKUserMessage;
}

// Text Claude Code could take for a slash command. Leading space doesn't
// make it one today, but is counted anyway.
export function looksLikeCommand(text: string): boolean {
  return /^\s*\//.test(text);
}

// "/name args", as the chat box's command is sent.
export function commandLine(name: string, args: string): string {
  return args.trim() ? `/${name} ${args.trim()}` : `/${name}`;
}

// The one message that runs a slash command: the user's own command from
// the chat box, after main checked it against the session's list and the
// app's allowlist (slashCommands.ts).
export function commandMessage(line: string): SDKUserMessage {
  return {
    type: 'user',
    message: { role: 'user', content: line },
    parent_tool_use_id: null,
    origin: { kind: 'human' },
  } as SDKUserMessage;
}

// An endless async queue of user messages: the prompt of a long-lived
// streaming-input session. push() adds a message; close() ends the session.
export class MessageQueue implements AsyncIterable<SDKUserMessage> {
  private items: SDKUserMessage[] = [];
  private waiting: ((result: IteratorResult<SDKUserMessage>) => void)[] = [];
  private closed = false;

  push(message: SDKUserMessage): void {
    if (this.closed) return;
    const resolve = this.waiting.shift();
    if (resolve) resolve({ value: message, done: false });
    else this.items.push(message);
  }

  close(): void {
    this.closed = true;
    for (const resolve of this.waiting.splice(0)) {
      resolve({ value: undefined, done: true });
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<SDKUserMessage> {
    return {
      next: () => {
        const item = this.items.shift();
        if (item) return Promise.resolve({ value: item, done: false });
        if (this.closed)
          return Promise.resolve({ value: undefined, done: true });
        return new Promise((resolve) => this.waiting.push(resolve));
      },
    };
  }
}

// --- Billing: only the Claude Max login, never a paid backend -----------------
//
// cleanEnv keeps API keys out of the environment, but Claude Code's own
// settings files can still pick a paid backend: an apiKeyHelper, cloud
// credential helpers, or an "env" block (applied inside Claude Code, after
// cleanEnv) that selects Bedrock, Vertex, a gateway or an API key. A session
// whose settings do that is never started, and every session's login is
// checked (accountInfo) before its first message is sent.

export const MANAGED_SETTINGS =
  '/Library/Application Support/ClaudeCode/managed-settings.json';

// Settings keys that make Claude Code use credentials other than the login.
const PAID_KEYS = [
  'apiKeyHelper',
  'awsAuthRefresh',
  'awsCredentialExport',
  'gcpAuthRefresh',
];
// "env" entries that select another backend, endpoint, key, or hijack the
// standalone login directory.
const PAID_ENV =
  /^(ANTHROPIC_|CLAUDE_CODE_USE_|CLAUDE_CONFIG_DIR$|CLAUDE_CODE_OAUTH_TOKEN$|AWS_BEARER_TOKEN_BEDROCK$)/;
// A proxy for a session's requests. On a local model they are plain http,
// so a proxy would read every prompt, file and tool result.
const PROXY_ENV = /^(https?|all|no)_proxy$/i;
// What keeps a local session's own traffic (usage events, error reports,
// feature flags) off Anthropic's and other hosts: Claude Code sends it
// there whatever the base URL is.
const LOCAL_QUIET_ENV: Record<string, string> = {
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
  DISABLE_TELEMETRY: '1',
  DISABLE_ERROR_REPORTING: '1',
  DO_NOT_TRACK: '1',
};

// The settings files Claude Code reads for a session in `cwd` (or only the
// managed one and optional standalone claudeDir, for a session that loads no
// project/home settings files).
export function settingsFiles(
  cwd?: string,
  home = os.homedir(),
  claudeDir?: string,
): string[] {
  const userSettings = claudeDir
    ? path.join(claudeDir, 'settings.json')
    : cwd
      ? path.join(home, '.claude', 'settings.json')
      : undefined;
  return [
    MANAGED_SETTINGS,
    ...(userSettings ? [userSettings] : []),
    ...(cwd
      ? [
          path.join(cwd, '.claude', 'settings.json'),
          path.join(cwd, '.claude', 'settings.local.json'),
        ]
      : []),
  ];
}

// Why these settings could bill something other than the Max plan, or
// undefined if they can't. Only key names are reported, never values.
//
// With `local` (a session on a local model) also a proxy, or turning back
// on what localModelEnv turns off: either would take the session's traffic
// off this Mac.
export function paidSettings(
  files: string[],
  read: (file: string) => string = (file) => readFileSync(file, 'utf8'),
  options?: { local?: boolean },
): string | undefined {
  for (const file of files) {
    let text: string;
    try {
      text = read(file);
    } catch {
      continue; // no such file
    }
    const json = text.replace(/^\uFEFF/, '');
    if (!json.trim()) continue;
    let settings: unknown;
    try {
      settings = JSON.parse(json);
    } catch {
      return `${file} could not be read: it is not valid JSON, so the app can't check that it keeps Claude on your Max plan. Fix or remove it.`;
    }
    if (!settings || typeof settings !== 'object') continue;
    const record = settings as Record<string, unknown>;
    const key = PAID_KEYS.find((k) => record[k] !== undefined);
    if (key)
      return `${file} sets "${key}", which would make Claude use other credentials than your Max plan. Remove it to use this app.`;
    const env = record.env;
    if (env && typeof env === 'object') {
      const name = Object.keys(env).find((k) => PAID_ENV.test(k));
      if (name)
        return `${file} sets ${name} in "env", which could make Claude bill something other than your Max plan. Remove it to use this app.`;
      const offMac =
        options?.local &&
        Object.entries(env).find(
          ([k, v]) =>
            PROXY_ENV.test(k) ||
            (Object.hasOwn(LOCAL_QUIET_ENV, k) &&
              String(v) !== LOCAL_QUIET_ENV[k]),
        )?.[0];
      if (offMac)
        return `${file} sets ${offMac} in "env", which could send a local model's work off this Mac. Remove it to use Local mode.`;
    }
  }
  return undefined;
}

const ACCOUNT_TIMEOUT_MS = 30_000;

// Ask the session which login it will use, before anything is sent: only
// first-party subscription login, with no API key. With `local` (a lead on
// a local model, see localModelEnv) only the dummy token instead, still with
// no API key and no other provider. Returns why not, or undefined if it is
// fine.
export async function checkAccount(
  session: { accountInfo(): Promise<AccountInfo> },
  timeoutMs = ACCOUNT_TIMEOUT_MS,
  options?: { local?: boolean },
): Promise<string | undefined> {
  const label = 'Claude';
  const runtime = 'Claude Code';
  let timer: ReturnType<typeof setTimeout> | undefined;
  let info: AccountInfo;
  try {
    info = await Promise.race([
      session.accountInfo(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`${runtime} did not answer`)),
          timeoutMs,
        );
      }),
    ]);
  } catch (err) {
    return `Stopped: could not confirm the ${label} login (${err instanceof Error ? err.message : String(err)}).`;
  } finally {
    clearTimeout(timer);
  }
  if (info.apiProvider && info.apiProvider !== 'firstParty')
    return `Stopped: ${label} is set up to use ${info.apiProvider}, which bills outside your subscription.`;
  if (info.apiKeySource && info.apiKeySource !== 'none')
    return `Stopped: ${label} would use an API key (${info.apiKeySource}), which bills the paid API.`;
  if (options?.local) {
    // Anything else (the Max login's own token) would be sent to the local
    // server.
    if (info.tokenSource !== LOCAL_TOKEN_SOURCE)
      return `Stopped: the local model would be reached with ${info.tokenSource ?? 'no token'} instead of the local token.`;
    return undefined;
  }
  if (!info.subscriptionType) {
    return 'Stopped: Claude Code is not signed in with a Claude plan. Sign in again in a terminal with: claude auth login';
  }
  return undefined;
}

// --- Local models: LM Studio on this Mac, never another host -----------------
//
// In Local mode everything (the orchestrator, the summaries, every agent)
// runs on a local model served by LM Studio's Anthropic-compatible API. Its only credential is a dummy token, so the Max
// login is never sent, and its only endpoint is one on this Mac (loopback).
// Checked against Claude Code (scripts/local-model-probe.mjs): with these
// variables every request carries "Bearer lmstudio" and nothing else, init
// reports apiKeySource "none", and accountInfo() reports firstParty, token
// source ANTHROPIC_AUTH_TOKEN and no plan. cleanEnv and paidSettings are
// unchanged: a settings file still may not set ANTHROPIC_* (that would win
// over these, inside Claude Code).

export const LOCAL_TOKEN = 'lmstudio';
export const DEFAULT_LOCAL_URL = 'http://localhost:1234';
// The token source accountInfo() reports for LOCAL_TOKEN.
const LOCAL_TOKEN_SOURCE = 'ANTHROPIC_AUTH_TOKEN';
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

// A model id as LM Studio lists it ("ibm/granite-4.2-8b", "qwen3.5-9b@q4_k_m").
export const LOCAL_MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._\-/@:]{0,199}$/;

// The smallest context a local model may be loaded with. Claude Code
// compacts at the context less the longest reply less about 13k, and an
// agent starts at about 25k (its prompt and every tool, none deferred on a
// local server). At 32k it compacts at about 15.7k, so every turn: Claude
// Code gives up ("autocompact is thrashing"), as seen on LM Studio. At 64k
// it compacts at about 48k, leaving an agent about 23k to work in.
export const LOCAL_MIN_CONTEXT = 65_536;
// The longest reply a local model is asked for: Claude Code keeps this much
// free too, so its default (32k) would leave nothing to work in.
export const LOCAL_MAX_OUTPUT = 4_096;
const LOCAL_MAX_CONTEXT = 1_000_000;

// `context`: the context LM Studio has the model loaded with, if known.
export type LocalModel = { url: string; model: string; context?: number };

// An http(s) URL on this Mac: localhost, 127.0.0.1 or [::1] (any port), with
// no user name or password. Not another device on the home network either:
// LM Studio serves plain http, so prompts and code would cross the Wi-Fi
// unencrypted, readable by anything else on it. Parsed as a browser would,
// so "localhost.evil.com", "localhost@evil.com" or "evil.com#@localhost"
// are other hosts.
export function isLoopbackUrl(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  return (
    (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
    LOOPBACK_HOSTS.has(parsed.hostname) &&
    !parsed.username &&
    !parsed.password
  );
}

// The environment of a session on a local model: `base` (cleanEnv's) plus the
// endpoint, the dummy token, and the model for every role, so helpers and
// background calls never ask the local server for a Claude model. Its context
// too: Claude Code doesn't know the model, so it would assume a window of a
// million tokens and never compact before LM Studio refused the request.
// No proxy, and none of Claude Code's own traffic to other hosts: nothing
// leaves this Mac. Throws for an endpoint off this Mac or an id that isn't
// one.
export function localModelEnv(
  base: Record<string, string>,
  local: LocalModel,
): Record<string, string> {
  if (!isLoopbackUrl(local.url))
    throw new Error(
      `Stopped: a local model must run on this Mac (localhost), not ${local.url}.`,
    );
  if (!LOCAL_MODEL_ID.test(local.model))
    throw new Error(`Stopped: "${local.model}" is not a local model id.`);
  // Straight to the local server: no proxy in between (see PROXY_ENV).
  const direct = Object.fromEntries(
    Object.entries(base).filter(([key]) => !PROXY_ENV.test(key)),
  );
  return {
    ...direct,
    NO_PROXY: '*',
    no_proxy: '*',
    ...LOCAL_QUIET_ENV,
    ANTHROPIC_BASE_URL: local.url,
    ANTHROPIC_AUTH_TOKEN: LOCAL_TOKEN,
    ANTHROPIC_DEFAULT_OPUS_MODEL: local.model,
    ANTHROPIC_DEFAULT_SONNET_MODEL: local.model,
    ANTHROPIC_DEFAULT_HAIKU_MODEL: local.model,
    ANTHROPIC_SMALL_FAST_MODEL: local.model,
    CLAUDE_CODE_SUBAGENT_MODEL: local.model,
    CLAUDE_CODE_MAX_CONTEXT_TOKENS: String(localContext(local.context)),
    CLAUDE_CODE_MAX_OUTPUT_TOKENS: String(LOCAL_MAX_OUTPUT),
  };
}

// The context to tell Claude Code: the one the model is loaded with, never
// under LOCAL_MIN_CONTEXT (below it Claude Code would compact at every turn;
// LM Studio refuses such requests anyway, and the app says so).
function localContext(loaded: number | undefined): number {
  return loaded !== undefined &&
    Number.isInteger(loaded) &&
    loaded > LOCAL_MIN_CONTEXT
    ? Math.min(loaded, LOCAL_MAX_CONTEXT)
    : LOCAL_MIN_CONTEXT;
}

const LOCAL_LIST_TIMEOUT_MS = 2_000;

// The chat models the local server lists (embedding models left out). LM
// Studio's own list says which are loaded and with what context; another
// server's (the standard /v1/models) gives the ids only. Only a server on
// this Mac is asked, and a redirect elsewhere is refused.
export async function fetchLocalModels(
  url: string,
  fetchFn: typeof fetch = fetch,
  timeoutMs = LOCAL_LIST_TIMEOUT_MS,
): Promise<LocalModelInfo[]> {
  if (!isLoopbackUrl(url))
    throw new Error(`${url} is not on this Mac (localhost).`);
  const base = url.replace(/\/+$/, '');
  const get = (path: string) =>
    fetchFn(`${base}${path}`, {
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
  let response = await get('/api/v0/models');
  const own = response.ok;
  if (!own) response = await get('/v1/models');
  if (!response.ok) throw new Error(`it answered ${response.status}`);
  const body = (await response.json()) as { data?: unknown };
  const rows = Array.isArray(body.data) ? body.data : [];
  const out: LocalModelInfo[] = [];
  for (const row of rows) {
    const m = (row ?? {}) as Record<string, unknown>;
    const id = m.id;
    if (typeof id !== 'string' || !LOCAL_MODEL_ID.test(id) || /embed/i.test(id))
      continue;
    if (m.type === 'embeddings') continue;
    if (!own) {
      out.push({ id });
      continue;
    }
    const loaded = m.state === 'loaded';
    const context = m.loaded_context_length;
    out.push({
      id,
      loaded,
      ...(loaded && typeof context === 'number' && Number.isInteger(context)
        ? { context }
        : {}),
    });
  }
  return out;
}
