// Starts the Python voice process (voice/bot.py) with `uv run` and follows
// the one-line JSON events it prints on stdout ("VO {...}"). The process
// listens on 127.0.0.1 only and checks a per-launch secret, which is passed in
// its environment (never on the command line) and handed to the renderer.
//
// If it crashes, it is started again a few times (after 1, 2 and 4 s), then
// the error stays on the dashboard. A problem it reported itself (missing
// models, say) is not retried: starting again would fail the same way.
import { type ChildProcess, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import type { VoiceState } from '../shared/types';
import { cleanEnv } from './sdk';

export type SpawnFn = typeof spawn;

export type VoiceProcessOptions = {
  voiceDir: string;
  // The renderer's origin, the only one allowed to call the voice process.
  allowedOrigin: string;
  kokoroVoice?: string;
  // Read at every start, so a change in Settings applies to the next one.
  speechToText?: () => string;
  spawnFn?: SpawnFn;
  locateUv?: () => string | undefined;
  // Added to the voice process's environment: where a packaged app lets uv
  // keep the Python environment (the app bundle is read-only).
  extraEnv?: Record<string, string>;
  // The uv a packaged app ships. Set, a missing uv means a damaged install.
  bundledUv?: string;
  // Leave out the dev dependency group (pytest). Voice setup installs the
  // packages without it, and --exact would otherwise add it back at every
  // start, which needs the network.
  noDev?: boolean;
  // Waits before each restart after a crash; its length is how many.
  restartDelaysMs?: number[];
  // Ready this long, it counts as working again: crashes count from zero.
  stableMs?: number;
  now?: () => number;
};

const STOP_GRACE_MS = 3000;
const RESTART_DELAYS_MS = [1000, 2000, 4000];
const STABLE_MS = 60_000;

// Apps started from Finder get a minimal PATH, so look in the usual places.
// A packaged app (`bundled` given) uses its own uv and nothing else.
export function findUv(
  exists: (p: string) => boolean = existsSync,
  envPath = process.env.PATH ?? '',
  bundled?: string,
): string | undefined {
  // A packaged app runs only the uv it ships, never one found on this Mac.
  if (bundled) return exists(bundled) ? bundled : undefined;
  const candidates = [
    path.join(os.homedir(), '.local', 'bin', 'uv'),
    '/opt/homebrew/bin/uv',
    '/usr/local/bin/uv',
    ...envPath
      .split(path.delimiter)
      .filter(Boolean)
      .map((dir) => path.join(dir, 'uv')),
  ];
  return candidates.find(exists);
}

// Keys and tokens for other services: the voice process never needs them.
// A credential word at the end of the name or before an underscore
// (AWS_SECRET_ACCESS_KEY, npm's ..._authToken), not inside a word
// (TOKENIZERS_PARALLELISM).
const SECRET_NAME = /(KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIALS?)(_|$)/i;

// The app's environment for a Python child, minus Anthropic and Claude
// variables and other credentials (it needs none).
export function scrubbedEnv(
  source: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const env = cleanEnv(source);
  for (const name of Object.keys(env))
    if (SECRET_NAME.test(name)) delete env[name];
  return env;
}

// The environment for the voice process: the scrubbed one plus the launch
// settings.
export function voiceEnv(
  secret: string,
  allowedOrigin: string,
  kokoroVoice?: string,
  source: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  return {
    ...scrubbedEnv(source),
    VO_SECRET: secret,
    VO_ALLOWED_ORIGIN: allowedOrigin,
    VO_PORT: '0',
    ...(kokoroVoice ? { VO_KOKORO_VOICE: kokoroVoice } : {}),
    // Nothing may leave the Mac: onnxruntime (Silero VAD) would
    // otherwise send usage telemetry to Microsoft. bot.py sets these too.
    ORT_DISABLE_TELEMETRY: '1',
    HF_HUB_DISABLE_TELEMETRY: '1',
    DO_NOT_TRACK: '1',
  };
}

// SIGKILL on uv alone would leave Python running, so kill the whole group.
// A child that already exited is left alone unless `reap` is set (right at its
// exit, to catch what it left in its group): later its pid may be someone
// else's.
export function killGroup(child: ChildProcess, reap = false): void {
  if (!reap && (child.exitCode != null || child.signalCode != null)) return;
  try {
    if (child.pid === undefined) throw new Error('no pid');
    process.kill(-child.pid, 'SIGKILL');
  } catch {
    child.kill('SIGKILL');
  }
}

export class VoiceProcess extends EventEmitter {
  readonly secret = randomBytes(32).toString('hex');
  private child?: ChildProcess;
  private stopping = false;
  private _state: VoiceState = { status: 'stopped' };
  // Restarts since it last worked for a while, and the one waiting to run.
  private restarts = 0;
  private restartTimer?: ReturnType<typeof setTimeout>;
  private readyAt?: number;

  constructor(private opts: VoiceProcessOptions) {
    super();
  }

  get state(): VoiceState {
    return this._state;
  }

  get running(): boolean {
    return this.child !== undefined;
  }

  // Where the renderer connects, once the process is ready.
  connectInfo(): { url: string; secret: string } | undefined {
    if (this._state.status !== 'ready' || !this._state.port) return undefined;
    return { url: `http://127.0.0.1:${this._state.port}`, secret: this.secret };
  }

  start(): void {
    clearTimeout(this.restartTimer);
    this.restartTimer = undefined;
    if (this.child) return;
    this.stopping = false;
    this.readyAt = undefined;
    const uv = (this.opts.locateUv ?? findUv)();
    if (!uv) {
      this.setState({
        status: 'error',
        text: this.opts.bundledUv
          ? "ClaudeGentic's installation is damaged (its uv is missing). Reinstall the app."
          : 'uv was not found. Install it (see the README), then restart the app.',
      });
      return;
    }
    this.setState({ status: 'starting', text: 'Starting the voice process…' });
    const spawnFn = this.opts.spawnFn ?? spawn;
    const stt = this.opts.speechToText?.();
    // --exact also removes packages the lock no longer lists. Without it, an
    // environment set up from an older lock keeps them: PyTorch, left over,
    // would be loaded at every start (spaCy uses it whenever it is there).
    const child = spawnFn(
      uv,
      [
        'run',
        '--frozen',
        '--exact',
        ...(this.opts.noDev ? ['--no-dev'] : []),
        'python',
        'bot.py',
      ],
      {
        cwd: this.opts.voiceDir,
        env: {
          ...voiceEnv(
            this.secret,
            this.opts.allowedOrigin,
            this.opts.kokoroVoice,
          ),
          ...this.opts.extraEnv,
          ...(stt ? { VO_STT: stt } : {}),
        },
        stdio: ['pipe', 'pipe', 'pipe'],
        // Its own process group, so a forced stop reaches Python under uv.
        detached: true,
      },
    );
    this.child = child;

    createInterface({ input: child.stdout! }).on('line', (line) =>
      this.handleLine(line),
    );
    createInterface({ input: child.stderr! }).on('line', (line) =>
      console.log(`[voice] ${line}`),
    );
    child.on('error', (err) => {
      // A process that never started emits no 'exit': forget it here, or
      // stop() would wait forever and start() could never try again.
      if (child.pid === undefined && this.child === child) {
        this.child = undefined;
      }
      this.setState({
        status: 'error',
        text: `The voice process could not start: ${err.message}`,
      });
    });
    child.on('exit', (code, signal) => {
      if (this.child === child) this.child = undefined;
      if (this.stopping) {
        this.setState({ status: 'stopped' });
      } else {
        // uv may have died alone: make sure no Python is left of it
        // before another one starts.
        killGroup(child, true);
        if (this._state.status !== 'error')
          this.crashed(signal ?? `exit code ${code}`);
      }
    });
  }

  // It stopped on its own without saying why: try again, a few times.
  private crashed(why: string): void {
    const now = (this.opts.now ?? Date.now)();
    const stable = this.opts.stableMs ?? STABLE_MS;
    if (this.readyAt !== undefined && now - this.readyAt >= stable)
      this.restarts = 0;
    const delays = this.opts.restartDelaysMs ?? RESTART_DELAYS_MS;
    if (this.restarts >= delays.length) {
      this.setState({
        status: 'error',
        text:
          delays.length > 0
            ? `The voice process keeps stopping (${why}). Restart the app to try again.`
            : `The voice process stopped unexpectedly (${why}).`,
      });
      return;
    }
    const delay = delays[this.restarts];
    this.restarts++;
    this.setState({
      status: 'starting',
      text: `The voice process stopped unexpectedly (${why}). Restarting (${this.restarts} of ${delays.length})…`,
    });
    this.restartTimer = setTimeout(() => {
      this.restartTimer = undefined;
      this.start();
    }, delay);
  }

  // Ask the process to exit (stdin closes and SIGTERM), then force it. A
  // restart that was waiting to run never does.
  stop(): Promise<void> {
    clearTimeout(this.restartTimer);
    this.restartTimer = undefined;
    this.stopping = true;
    const child = this.child;
    if (!child) {
      if (this._state.status === 'starting')
        this.setState({ status: 'stopped' });
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      const timer = setTimeout(() => killGroup(child), STOP_GRACE_MS);
      child.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
      child.stdin?.end();
      child.kill('SIGTERM');
    });
  }

  private handleLine(line: string): void {
    if (!line.startsWith('VO ')) {
      console.log(`[voice] ${line}`);
      return;
    }
    let message: { event?: unknown; text?: unknown; port?: unknown };
    try {
      message = JSON.parse(line.slice(3));
    } catch {
      return;
    }
    if (typeof message !== 'object' || message === null) return;
    const text = typeof message.text === 'string' ? message.text : undefined;
    if (message.event === 'status') {
      this.setState({ status: 'starting', text });
    } else if (message.event === 'ready' && typeof message.port === 'number') {
      this.readyAt = (this.opts.now ?? Date.now)();
      this.setState({ status: 'ready', port: message.port });
    } else if (message.event === 'error') {
      // Its last lines can arrive after the exit: a problem it reported is
      // never retried, even if a restart was already waiting.
      clearTimeout(this.restartTimer);
      this.restartTimer = undefined;
      this.setState({ status: 'error', text });
    }
  }

  private setState(state: VoiceState): void {
    this._state = state;
    this.emit('state', state);
  }
}
