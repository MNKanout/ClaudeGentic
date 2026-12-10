// An app opened from Finder gets a minimal PATH (/usr/bin:/bin:...), without
// git, npm or Homebrew, so the agents' shell tools would not find them. The
// user's login shell knows the real one: it is read once at startup and
// merged into process.env.PATH.
import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';

export type ExecFileFn = (
  file: string,
  args: string[],
  options: { timeout: number; killSignal: 'SIGKILL' },
) => Promise<{ stdout: string }>;

const START = '__CLAUDEGENTIC_PATH_START__';
const END = '__CLAUDEGENTIC_PATH_END__';
// A fixed script: nothing from outside is put into it. The markers keep the
// answer apart from whatever the shell's startup files print.
const SCRIPT = `printf '%s' "${START}\${PATH}${END}"`;
const TIMEOUT_MS = 3000;

// The PATH the login shell ends up with, or undefined if it can't be read
// (no shell, an error, or no answer within the timeout).
export async function readLoginPath(
  shell = process.env.SHELL,
  run: ExecFileFn = promisify(execFile) as unknown as ExecFileFn,
  timeoutMs = TIMEOUT_MS,
): Promise<string | undefined> {
  // SHELL comes from the environment: only an absolute path is run.
  const file = shell && path.isAbsolute(shell) ? shell : '/bin/zsh';
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    // The timeout kills the shell, but a child of it that keeps the output
    // open could still hold the answer back: so the wait is capped here too.
    const { stdout } = await Promise.race([
      run(file, ['-ilc', SCRIPT], {
        timeout: timeoutMs,
        killSignal: 'SIGKILL',
      }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('timed out')), timeoutMs);
      }),
    ]);
    const start = stdout.lastIndexOf(START);
    const end = stdout.indexOf(END, start);
    if (start < 0 || end < 0) return undefined;
    return stdout.slice(start + START.length, end) || undefined;
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

// `current` first, then what `extra` adds, each folder once.
export function mergePath(current: string, extra: string): string {
  const folders = [
    ...current.split(path.delimiter),
    ...extra.split(path.delimiter),
  ];
  // Only absolute folders: a relative one would run programs from wherever
  // the app happens to be.
  return [...new Set(folders.filter((f) => path.isAbsolute(f)))].join(
    path.delimiter,
  );
}

// Adds the login shell's PATH to `env`. A failure keeps the PATH as it is.
export async function addLoginPath(
  env: NodeJS.ProcessEnv = process.env,
  run?: ExecFileFn,
): Promise<void> {
  const login = await readLoginPath(env.SHELL, run);
  if (login) env.PATH = mergePath(env.PATH ?? '', login);
}
