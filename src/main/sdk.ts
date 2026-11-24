// Shared helpers for running Claude Agent SDK sessions from the main process.
import { mkdirSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  AccountInfo,
  SDKUserMessage,
} from '@anthropic-ai/claude-agent-sdk';

export type Sdk = typeof import('@anthropic-ai/claude-agent-sdk');

let sdkPromise: Promise<Sdk> | undefined;

// The SDK is ESM-only while the main process is bundled as CommonJS, so it is
// kept external (vite.main.config.mts) and loaded with a dynamic import.
export function loadSdk(): Promise<Sdk> {
  sdkPromise ??= import('@anthropic-ai/claude-agent-sdk');
  return sdkPromise;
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
export function paidSettings(
  files: string[],
  read: (file: string) => string = (file) => readFileSync(file, 'utf8'),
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
    }
  }
  return undefined;
}

const ACCOUNT_TIMEOUT_MS = 30_000;

// Ask the session which login it will use, before anything is sent: only
// first-party subscription login, with no API key. Returns why not, or
// undefined if it is fine.
export async function checkAccount(
  session: { accountInfo(): Promise<AccountInfo> },
  timeoutMs = ACCOUNT_TIMEOUT_MS,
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
  if (!info.subscriptionType) {
    return 'Stopped: Claude Code is not signed in with a Claude plan. Sign in again in a terminal with: claude auth login';
  }
  return undefined;
}
