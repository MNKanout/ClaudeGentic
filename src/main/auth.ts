// Standalone authentication and billing checks for Claude and Antigravity.
// Credentials live strictly inside ~/.voice-orchestrator/{claude,antigravity}
// so the user's global ~/.claude and ~/.gemini setups are never touched.
import { spawn } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AuthState } from '../shared/types';
import { AcpClient, AcpRpcError, type SpawnFn } from './acp';
import { cleanEnv, paidSettings, settingsFiles } from './sdk';

export const AGY_APP_DATA_DIR = 'vo-agy';

const AGY_AUTH_TIMEOUT_MS = 5 * 60_000;
const CLAUDE_LOGIN_TIMEOUT_MS = 5 * 60_000;
const PROBE_TIMEOUT_MS = 20_000;

export type ExecResult = {
  code: number | null;
  stdout: string;
  stderr: string;
};

export type ExecFn = (
  binary: string,
  args: string[],
  env: Record<string, string>,
  timeoutMs?: number,
) => Promise<ExecResult>;

// Apps started from Finder get a minimal PATH, so search standard locations.
export function findBinary(
  name: string,
  extraPaths: string[] = [],
  exists: (p: string) => boolean = existsSync,
  envPath = process.env.PATH ?? '',
  home = os.homedir(),
): string | undefined {
  const candidates = [
    ...extraPaths,
    path.join('/opt/homebrew/bin', name),
    path.join('/usr/local/bin', name),
    path.join(home, '.local', 'bin', name),
    ...envPath
      .split(path.delimiter)
      .filter(Boolean)
      .map((dir) => path.join(dir, name)),
  ];
  return candidates.find(exists);
}

// Environment for Antigravity ACP processes. Strips all API key / Vertex /
// Anthropic / Claude variables so usage can only go through Google OAuth.
export function cleanAgyEnv(
  source: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  return cleanEnv(source);
}

const PAID_AGY_ENV =
  /^(GEMINI_API_KEY|GOOGLE_API_KEY|GOOGLE_GENAI_|GOOGLE_APPLICATION_CREDENTIALS$|GOOGLE_CLOUD_)/;

function checkAgyAuthBlock(auth: unknown, file: string): string | undefined {
  if (!auth || typeof auth !== 'object' || Array.isArray(auth))
    return undefined;
  const authRecord = auth as Record<string, unknown>;
  for (const field of ['type', 'selectedType'] as const) {
    const val = authRecord[field];
    if (val === undefined) continue;
    if (val !== 'oauth-personal') {
      return `${file} sets auth.${field} to "${String(val)}", which is not allowed (only "oauth-personal" is permitted).`;
    }
  }
  return undefined;
}

// Check Antigravity settings files (isolated app dir, gemini dir, and optional
// project .gemini/settings*.json) for any paid-API or enterprise configuration.
// Fails closed on invalid JSON.
export function antigravityPaidSettings(
  antigravityDir: string,
  cwd?: string,
  read: (file: string) => string = (file) => readFileSync(file, 'utf8'),
): string | undefined {
  const files = [
    path.join(antigravityDir, AGY_APP_DATA_DIR, 'settings.json'),
    path.join(antigravityDir, 'settings.json'),
    ...(cwd
      ? [
          path.join(cwd, '.gemini', 'settings.json'),
          path.join(cwd, '.gemini', 'settings.local.json'),
        ]
      : []),
  ];

  for (const file of files) {
    let text: string;
    try {
      text = read(file);
    } catch {
      continue; // missing settings file is fine
    }
    const json = text.replace(/^\uFEFF/, '');
    if (!json.trim()) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(json);
    } catch {
      return `${file} could not be read: it is not valid JSON, so the app can't verify Google subscription billing. Fix or remove it.`;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      continue;
    }
    const record = parsed as Record<string, unknown>;
    if (record.modelProvider === 'gemini') {
      return `${file} sets "modelProvider" to "gemini", which uses a paid Gemini API key instead of your Google subscription.`;
    }
    if (record.useG1Credits === true) {
      return `${file} sets "useG1Credits" to true, which bills Google One credits.`;
    }
    const authProblem = checkAgyAuthBlock(record.auth, file);
    if (authProblem) return authProblem;
    if (
      record.security &&
      typeof record.security === 'object' &&
      !Array.isArray(record.security)
    ) {
      const secAuthProblem = checkAgyAuthBlock(
        (record.security as Record<string, unknown>).auth,
        file,
      );
      if (secAuthProblem) return secAuthProblem;
    }
    const env = record.env;
    if (env && typeof env === 'object' && !Array.isArray(env)) {
      const badEnv = Object.keys(env).find((k) => PAID_AGY_ENV.test(k));
      if (badEnv) {
        return `${file} sets ${badEnv} in "env", which could bill a paid Google API.`;
      }
    }
  }
  return undefined;
}

function defaultExec(
  binary: string,
  args: string[],
  env: Record<string, string>,
  timeoutMs = PROBE_TIMEOUT_MS,
): Promise<ExecResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(binary, args, {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk;
    });
    const timer =
      timeoutMs > 0
        ? setTimeout(() => {
            child.kill('SIGTERM');
            reject(new Error(`${path.basename(binary)} timed out`));
          }, timeoutMs)
        : undefined;
    child.on('error', (err) => {
      if (timer) clearTimeout(timer);
      reject(err);
    });
    child.on('exit', (code) => {
      if (timer) clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

export type ClaudeAuthOptions = {
  claudeConfigDir: string;
  binaryPath?: string;
  execFn?: ExecFn;
  read?: (file: string) => string;
  exists?: (p: string) => boolean;
};

type ClaudeStatusJson = {
  loggedIn?: boolean;
  authMethod?: string;
  apiProvider?: string;
  email?: string;
  subscriptionType?: string;
};

export async function checkClaudeAuth(
  opts: ClaudeAuthOptions,
): Promise<AuthState> {
  mkdirSync(opts.claudeConfigDir, { recursive: true, mode: 0o700 });
  const risk = paidSettings(
    settingsFiles(undefined, undefined, opts.claudeConfigDir),
    opts.read,
  );
  if (risk) {
    return { status: 'error', provider: 'claude', error: risk };
  }
  const binary =
    opts.binaryPath ?? findBinary('claude', [], opts.exists ?? existsSync);
  if (!binary) {
    return {
      status: 'error',
      provider: 'claude',
      error:
        'Claude Code CLI ("claude") was not found. Install Claude Code to sign in with Claude.',
    };
  }
  const exec = opts.execFn ?? defaultExec;
  let result: ExecResult;
  try {
    result = await exec(
      binary,
      ['auth', 'status', '--json'],
      cleanEnv(process.env, { claudeConfigDir: opts.claudeConfigDir }),
    );
  } catch (err) {
    return {
      status: 'error',
      provider: 'claude',
      error: `Could not check Claude login: ${message(err)}`,
    };
  }

  let info: ClaudeStatusJson;
  try {
    info = JSON.parse(result.stdout) as ClaudeStatusJson;
  } catch {
    if (result.code === 0) {
      return {
        status: 'error',
        provider: 'claude',
        error: 'Claude auth status returned invalid JSON.',
      };
    }
    return { status: 'signed-out', provider: 'claude' };
  }

  if (info.loggedIn !== true) {
    return { status: 'signed-out', provider: 'claude' };
  }
  if (info.apiProvider && info.apiProvider !== 'firstParty') {
    return {
      status: 'error',
      provider: 'claude',
      error: `Claude is configured for ${info.apiProvider} instead of first-party Claude subscription.`,
    };
  }
  if (info.authMethod && info.authMethod !== 'claude.ai') {
    return {
      status: 'error',
      provider: 'claude',
      error: `Claude auth method "${info.authMethod}" is not a claude.ai subscription login.`,
    };
  }
  if (!info.subscriptionType) {
    return {
      status: 'error',
      provider: 'claude',
      error:
        'This Claude account does not have an active Claude Pro or Max subscription.',
    };
  }
  return {
    status: 'signed-in',
    provider: 'claude',
    account: info.email,
    plan: info.subscriptionType,
  };
}

export async function signInClaude(
  opts: ClaudeAuthOptions,
): Promise<AuthState> {
  mkdirSync(opts.claudeConfigDir, { recursive: true, mode: 0o700 });
  const risk = paidSettings(
    settingsFiles(undefined, undefined, opts.claudeConfigDir),
    opts.read,
  );
  if (risk) {
    return { status: 'error', provider: 'claude', error: risk };
  }
  const binary =
    opts.binaryPath ?? findBinary('claude', [], opts.exists ?? existsSync);
  if (!binary) {
    return {
      status: 'error',
      provider: 'claude',
      error:
        'Claude Code CLI ("claude") was not found. Install Claude Code to sign in with Claude.',
    };
  }
  const exec = opts.execFn ?? defaultExec;
  try {
    const res = await exec(
      binary,
      ['auth', 'login', '--claudeai'],
      cleanEnv(process.env, { claudeConfigDir: opts.claudeConfigDir }),
      CLAUDE_LOGIN_TIMEOUT_MS,
    );
    if (res.code !== 0) {
      const detail = (res.stderr || res.stdout).trim();
      return {
        status: 'error',
        provider: 'claude',
        error: detail || `Claude sign-in failed (exit ${res.code ?? 'error'}).`,
      };
    }
  } catch (err) {
    return {
      status: 'error',
      provider: 'claude',
      error: `Claude sign-in failed: ${message(err)}`,
    };
  }
  const checked = await checkClaudeAuth(opts);
  if (checked.status === 'signed-out') {
    return {
      status: 'error',
      provider: 'claude',
      error: 'Claude sign-in did not complete.',
    };
  }
  return checked;
}

export async function signOutClaude(
  opts: ClaudeAuthOptions,
): Promise<AuthState> {
  const binary =
    opts.binaryPath ?? findBinary('claude', [], opts.exists ?? existsSync);
  if (binary && existsSync(opts.claudeConfigDir)) {
    const exec = opts.execFn ?? defaultExec;
    try {
      await exec(
        binary,
        ['auth', 'logout'],
        cleanEnv(process.env, { claudeConfigDir: opts.claudeConfigDir }),
      );
    } catch {
      // Best-effort CLI logout; clear isolated folder below either way.
    }
  }
  if (existsSync(opts.claudeConfigDir)) {
    clearIsolatedDir(opts.claudeConfigDir, 'claude');
  }
  return { status: 'signed-out', provider: 'claude' };
}

export type AntigravityAuthOptions = {
  antigravityDir: string;
  binaryPath?: string;
  spawnFn?: SpawnFn;
  read?: (file: string) => string;
  exists?: (p: string) => boolean;
};

type AcpInitResult = {
  agentCapabilities?: {
    auth?: {
      logout?: unknown;
    };
  };
};

type AcpSessionNewResult = {
  sessionId?: string;
  _meta?: {
    antigravity?: {
      tier?: {
        name?: string;
      };
    };
  };
};

function agyArgs(antigravityDir: string): string[] {
  return [
    'acp',
    '--gemini-dir',
    antigravityDir,
    '--app-data-dir',
    AGY_APP_DATA_DIR,
    '--disable-telemetry',
  ];
}

function tierPlan(result: AcpSessionNewResult | undefined): string {
  return result?._meta?.antigravity?.tier?.name || 'Google Account';
}

function openAgyProbe(binary: string, opts: AntigravityAuthOptions): AcpClient {
  return new AcpClient({
    binary,
    args: agyArgs(opts.antigravityDir),
    env: cleanAgyEnv(),
    cwd: opts.antigravityDir,
    spawnFn: opts.spawnFn,
  });
}

export async function checkAntigravityAuth(
  opts: AntigravityAuthOptions,
): Promise<AuthState> {
  mkdirSync(opts.antigravityDir, { recursive: true, mode: 0o700 });
  const risk = antigravityPaidSettings(
    opts.antigravityDir,
    undefined,
    opts.read,
  );
  if (risk) {
    return { status: 'error', provider: 'antigravity', error: risk };
  }
  const binary =
    opts.binaryPath ?? findBinary('agy', [], opts.exists ?? existsSync);
  if (!binary) {
    return {
      status: 'error',
      provider: 'antigravity',
      error:
        'Antigravity CLI ("agy") was not found. Install Antigravity to sign in with Google.',
    };
  }
  const client = openAgyProbe(binary, opts);
  try {
    await client.request<AcpInitResult>('initialize', {
      protocolVersion: 1,
      clientCapabilities: {},
    });
    const session = await client.request<AcpSessionNewResult>('session/new', {
      cwd: opts.antigravityDir,
      mcpServers: [],
    });
    return {
      status: 'signed-in',
      provider: 'antigravity',
      plan: tierPlan(session),
    };
  } catch (err) {
    if (
      err instanceof AcpRpcError &&
      (err.code === -32000 || /authentication required/i.test(err.message))
    ) {
      return { status: 'signed-out', provider: 'antigravity' };
    }
    return {
      status: 'error',
      provider: 'antigravity',
      error: `Could not check Antigravity login: ${message(err)}`,
    };
  } finally {
    client.close();
  }
}

export async function signInAntigravity(
  opts: AntigravityAuthOptions,
): Promise<AuthState> {
  mkdirSync(opts.antigravityDir, { recursive: true, mode: 0o700 });
  const risk = antigravityPaidSettings(
    opts.antigravityDir,
    undefined,
    opts.read,
  );
  if (risk) {
    return { status: 'error', provider: 'antigravity', error: risk };
  }
  const binary =
    opts.binaryPath ?? findBinary('agy', [], opts.exists ?? existsSync);
  if (!binary) {
    return {
      status: 'error',
      provider: 'antigravity',
      error:
        'Antigravity CLI ("agy") was not found. Install Antigravity to sign in with Google.',
    };
  }
  const client = openAgyProbe(binary, opts);
  try {
    await client.request<AcpInitResult>('initialize', {
      protocolVersion: 1,
      clientCapabilities: {},
    });
    await client.request(
      'authenticate',
      { methodId: 'oauth-personal' },
      AGY_AUTH_TIMEOUT_MS,
    );
    const session = await client.request<AcpSessionNewResult>('session/new', {
      cwd: opts.antigravityDir,
      mcpServers: [],
    });
    return {
      status: 'signed-in',
      provider: 'antigravity',
      plan: tierPlan(session),
    };
  } catch (err) {
    return {
      status: 'error',
      provider: 'antigravity',
      error: `Google sign-in failed: ${message(err)}`,
    };
  } finally {
    client.close();
  }
}

export async function signOutAntigravity(
  opts: AntigravityAuthOptions,
): Promise<AuthState> {
  const binary =
    opts.binaryPath ?? findBinary('agy', [], opts.exists ?? existsSync);
  let loggedOut = false;
  if (binary && existsSync(opts.antigravityDir)) {
    const client = openAgyProbe(binary, opts);
    try {
      const init = await client.request<AcpInitResult>('initialize', {
        protocolVersion: 1,
        clientCapabilities: {},
      });
      if (init?.agentCapabilities?.auth?.logout !== undefined) {
        await client.request('auth/logout', {});
        loggedOut = true;
      }
    } catch {
      // Fall back to clearing the isolated standalone directory below.
    } finally {
      client.close();
    }
  }
  if (!loggedOut && existsSync(opts.antigravityDir)) {
    clearIsolatedDir(opts.antigravityDir, 'antigravity');
  }
  return { status: 'signed-out', provider: 'antigravity' };
}

function clearIsolatedDir(dir: string, expectedBasename: string): void {
  // Guardrail: never touch anything outside the dedicated provider folder.
  if (path.basename(dir) !== expectedBasename) return;
  for (const entry of readdirSync(dir)) {
    rmSync(path.join(dir, entry), { recursive: true, force: true });
  }
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
