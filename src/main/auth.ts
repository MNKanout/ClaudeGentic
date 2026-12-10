// Standalone Claude authentication and billing checks. Credentials live
// strictly inside ~/.claudegentic/claude, so the user's global
// ~/.claude login is never touched.
import { spawn } from 'node:child_process';
import {
  accessSync,
  constants,
  existsSync,
  mkdirSync,
  readdirSync,
  rmSync,
  statSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AuthState } from '../shared/types';
import { cleanEnv, paidSettings, settingsFiles } from './sdk';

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

// A regular file the user may run.
export function isExecutableFile(p: string): boolean {
  try {
    if (!statSync(p).isFile()) return false;
    accessSync(p, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

// Apps started from Finder get a minimal PATH, so search standard locations.
export function findBinary(
  name: string,
  extraPaths: string[] = [],
  exists: (p: string) => boolean = isExecutableFile,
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
  // A relative PATH entry (".") would run whatever is in the current folder.
  return candidates.filter((c) => path.isAbsolute(c)).find(exists);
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

// True if version `a` is older than `b` (both "major.minor.patch").
export function isOlderVersion(a: string, b: string): boolean {
  const parts = (v: string) => v.split('.').map((n) => Number.parseInt(n, 10));
  const [x, y] = [parts(a), parts(b)];
  for (let i = 0; i < 3; i++) {
    if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) < (y[i] || 0);
  }
  return false;
}

export type ClaudeAuthOptions = {
  claudeConfigDir: string;
  // The oldest Claude Code the app can run its sessions on. Checked only
  // when set (a packaged app runs the installed one, see withClaudeCodePath).
  minClaudeVersion?: string;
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
    return { status: 'error', error: risk };
  }
  const binary =
    opts.binaryPath ??
    findBinary('claude', [], opts.exists ?? isExecutableFile);
  if (!binary) {
    return {
      status: 'error',
      error:
        'Claude Code CLI ("claude") was not found. Install Claude Code to sign in with Claude.',
    };
  }
  const exec = opts.execFn ?? defaultExec;
  const tooOld = await oldClaudeCode(binary, exec, opts.minClaudeVersion);
  if (tooOld) return { status: 'error', error: tooOld };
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
        error: 'Claude auth status returned invalid JSON.',
      };
    }
    return { status: 'signed-out' };
  }

  if (info.loggedIn !== true) {
    return { status: 'signed-out' };
  }
  if (info.apiProvider && info.apiProvider !== 'firstParty') {
    return {
      status: 'error',
      error: `Claude is configured for ${info.apiProvider} instead of first-party Claude subscription.`,
    };
  }
  if (info.authMethod && info.authMethod !== 'claude.ai') {
    return {
      status: 'error',
      error: `Claude auth method "${info.authMethod}" is not a claude.ai subscription login.`,
    };
  }
  if (!info.subscriptionType) {
    return {
      status: 'error',
      error:
        'This Claude account does not have an active Claude Pro or Max subscription.',
    };
  }
  return {
    status: 'signed-in',
    account: info.email,
    plan: info.subscriptionType,
  };
}

// An error text if the installed Claude Code is older than `min`. A version
// that can't be read is let through: sign-in would show the real problem.
async function oldClaudeCode(
  binary: string,
  exec: ExecFn,
  min: string | undefined,
): Promise<string | undefined> {
  if (!min) return undefined;
  try {
    const res = await exec(binary, ['--version'], cleanEnv());
    const found = /\d+\.\d+\.\d+/.exec(res.stdout)?.[0];
    if (found && isOlderVersion(found, min))
      return `Claude Code ${found} is older than this app needs (${min}). Update it with "claude update", then try again.`;
  } catch {
    // Not readable: carry on.
  }
  return undefined;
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
    return { status: 'error', error: risk };
  }
  const binary =
    opts.binaryPath ??
    findBinary('claude', [], opts.exists ?? isExecutableFile);
  if (!binary) {
    return {
      status: 'error',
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
        error: detail || `Claude sign-in failed (exit ${res.code ?? 'error'}).`,
      };
    }
  } catch (err) {
    return {
      status: 'error',
      error: `Claude sign-in failed: ${message(err)}`,
    };
  }
  const checked = await checkClaudeAuth(opts);
  if (checked.status === 'signed-out') {
    return {
      status: 'error',
      error: 'Claude sign-in did not complete.',
    };
  }
  return checked;
}

export async function signOutClaude(
  opts: ClaudeAuthOptions,
): Promise<AuthState> {
  const binary =
    opts.binaryPath ??
    findBinary('claude', [], opts.exists ?? isExecutableFile);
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
  return { status: 'signed-out' };
}

function clearIsolatedDir(dir: string, expectedBasename: string): void {
  // Guardrail: never touch anything outside the app's own Claude folder.
  if (path.basename(dir) !== expectedBasename) return;
  for (const entry of readdirSync(dir)) {
    rmSync(path.join(dir, entry), { recursive: true, force: true });
  }
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
