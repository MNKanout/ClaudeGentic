// First-run voice setup, with no terminal: installs the voice process's
// Python packages (`uv sync`) and downloads the speech models
// (`models.py --progress`), and says whether both are in place.
//
// Nothing here downloads on its own: check() only looks at files, and run()
// is started by the user's click. A cancelled or failed run is picked up
// where it stopped by the next one (uv and the Hugging Face cache resume).
import { type ChildProcess, spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import {
  existsSync,
  mkdirSync,
  rmSync,
  statfsSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
import type { SpeechToText, VoiceSetupState } from '../shared/types';
import {
  downloadBytes,
  hubCacheDir,
  modelsFor,
  snapshotDir,
} from './voiceModels';
import { type SpawnFn, findUv, killGroup, scrubbedEnv } from './voiceProcess';

export type VoiceSetupOptions = {
  voiceDir: string;
  // Where the Python environment is: the app's data folder when packaged,
  // voice/.venv in development.
  envDir: string;
  // Where setup keeps its own marker (the app's data folder).
  stateDir: string;
  speechToText: () => SpeechToText;
  // Added to every child's environment (where a packaged app keeps the
  // Python environment, and that it is packaged).
  extraEnv?: Record<string, string>;
  // The uv a packaged app ships. Set, a missing uv means a damaged install.
  bundledUv?: string;
  // The same flag the voice process starts with (see VoiceProcessOptions).
  noDev?: boolean;
  spawnFn?: SpawnFn;
  locateUv?: () => string | undefined;
  exists?: (p: string) => boolean;
  // Free bytes on the volume of a folder, or undefined if unknown.
  freeBytes?: (dir: string) => number | undefined;
  // The environment the hub cache location is read from.
  env?: NodeJS.ProcessEnv;
};

const STEP_TEXT = {
  packages: 'Installing Python and voice packages…',
  models: 'Downloading speech models…',
} as const;
const STDERR_LINES = 10;

// Free bytes on the disk a folder is (or would be) on. On a first launch the
// app's data folder may not exist yet, so ask the nearest folder that does.
export function defaultFreeBytes(dir: string): number | undefined {
  for (let current = dir; ; current = path.dirname(current)) {
    try {
      const fs = statfsSync(current);
      return fs.bavail * fs.bsize;
    } catch {
      if (path.dirname(current) === current) return undefined;
    }
  }
}

// A line of a child's error output, fit to show: no credentials in a URL,
// and not a wall of text.
export function showable(line: string): string {
  return line
    .replace(/(https?:\/\/[^\s?#]*)[?#]\S*/g, '$1')
    .replace(/\/\/[^/@\s]+@/g, '//')
    .slice(0, 300);
}

export class VoiceSetup extends EventEmitter {
  private _state: VoiceSetupState = { status: 'checking' };
  private child?: ChildProcess;
  private cancelled = false;

  constructor(private opts: VoiceSetupOptions) {
    super();
  }

  get state(): VoiceSetupState {
    return this._state;
  }

  get running(): boolean {
    return this._state.status === 'running';
  }

  // Set while the packages are being installed, and kept when that is
  // interrupted: uv has made the environment (pyvenv.cfg) before the packages
  // are in it, so the environment alone doesn't prove they are.
  private get marker(): string {
    return path.join(this.opts.stateDir, 'voice-setup-unfinished');
  }

  // File checks only: no Python, no network. A running setup keeps its state.
  check(): VoiceSetupState {
    return this.running ? this._state : this.evaluate();
  }

  private evaluate(): VoiceSetupState {
    const exists = this.opts.exists ?? existsSync;
    const stt = this.opts.speechToText();
    const cache = hubCacheDir(this.opts.env);
    const environment =
      exists(path.join(this.opts.envDir, 'pyvenv.cfg')) && !exists(this.marker);
    const models = modelsFor(stt).every((model) =>
      model.files.every((file) =>
        exists(path.join(snapshotDir(cache, model), file)),
      ),
    );
    if (environment && models) return this.set({ status: 'ready' });
    const free = (this.opts.freeBytes ?? defaultFreeBytes)(this.opts.stateDir);
    return this.set({
      status: 'needed',
      total: downloadBytes(stt),
      ...(free !== undefined ? { freeBytes: free } : {}),
    });
  }

  // Installs the packages, then downloads the models. Resolves when it is
  // over (ready, failed or cancelled); the outcome is in `state`. Never
  // rejects, and never stays "running" after something unexpected throws.
  async run(): Promise<void> {
    if (this.running) return;
    try {
      await this.runSteps();
    } catch (err) {
      if (this.child) killGroup(this.child);
      const { total, freeBytes } = this._state;
      this.fail(
        `Setup failed: ${showable(err instanceof Error ? err.message : String(err))}`,
        {
          ...(total !== undefined ? { total } : {}),
          ...(freeBytes !== undefined ? { freeBytes } : {}),
        },
      );
    }
  }

  private async runSteps(): Promise<void> {
    const uv = (
      this.opts.locateUv ??
      (() => findUv(existsSync, process.env.PATH, this.opts.bundledUv))
    )();
    if (!uv) {
      this.set({
        status: 'error',
        text: this.opts.bundledUv
          ? "ClaudeGentic's installation is damaged (its uv is missing). Reinstall the app."
          : 'uv was not found. Install it (see the README), then try again.',
      });
      return;
    }
    this.cancelled = false;
    const stt = this.opts.speechToText();
    const total = downloadBytes(stt);
    const free = (this.opts.freeBytes ?? defaultFreeBytes)(this.opts.stateDir);
    const keep = { total, ...(free !== undefined ? { freeBytes: free } : {}) };
    const noDev = this.opts.noDev ? ['--no-dev'] : [];

    this.set({
      status: 'running',
      step: 'packages',
      text: STEP_TEXT.packages,
      ...keep,
    });
    try {
      // Only while the environment isn't known to be complete: a stopped
      // Repair on a working install must leave it ready.
      const exists = this.opts.exists ?? existsSync;
      if (
        !exists(path.join(this.opts.envDir, 'pyvenv.cfg')) ||
        exists(this.marker)
      ) {
        mkdirSync(this.opts.stateDir, { recursive: true });
        writeFileSync(this.marker, '');
      }
    } catch (err) {
      this.fail(`Could not prepare the setup: ${showable(String(err))}`, keep);
      return;
    }
    const packages = await this.exec(uv, ['sync', '--frozen', ...noDev]);
    if (this.cancelled) return this.stopped();
    if (packages.error !== undefined) {
      this.fail(
        `Installing the voice packages failed: ${packages.error}`,
        keep,
      );
      return;
    }
    rmSync(this.marker, { force: true });

    this.set({
      status: 'running',
      step: 'models',
      text: STEP_TEXT.models,
      bytes: 0,
      ...keep,
    });
    const models = await this.exec(
      uv,
      [
        'run',
        '--frozen',
        '--exact',
        ...noDev,
        'python',
        'models.py',
        '--progress',
        stt,
      ],
      (message) => {
        if (
          message.event === 'progress' &&
          typeof message.bytes === 'number' &&
          typeof message.total === 'number' &&
          message.bytes >= 0 &&
          message.total > 0
        )
          this.set({
            status: 'running',
            step: 'models',
            text: STEP_TEXT.models,
            bytes: Math.min(message.bytes, total),
            ...keep,
          });
      },
    );
    if (this.cancelled) return this.stopped();
    if (models.error !== undefined) {
      this.fail(`Downloading the speech models failed: ${models.error}`, keep);
      return;
    }
    // Trust the files, not the exit code.
    if (this.evaluate().status !== 'ready')
      this.fail('Setup finished, but some files are still missing.', keep);
  }

  // Stops the run now. The next one resumes.
  cancel(): void {
    if (!this.running) return;
    this.cancelled = true;
    if (this.child) killGroup(this.child);
  }

  private stopped(): void {
    this.cancelled = false;
    this.evaluate();
  }

  private fail(text: string, keep: Partial<VoiceSetupState>): void {
    this.set({ status: 'error', text, ...keep });
  }

  // Runs uv and follows its "VO {...}" lines. error is the reason it failed.
  private exec(
    uv: string,
    args: string[],
    onMessage?: (message: Record<string, unknown>) => void,
  ): Promise<{ error?: string }> {
    return new Promise((resolve) => {
      const tail: string[] = [];
      let reported: string | undefined;
      let settled = false;
      const finish = (error?: string) => {
        if (settled) return;
        settled = true;
        this.child = undefined;
        resolve(error === undefined ? {} : { error });
      };
      let child: ChildProcess;
      try {
        child = (this.opts.spawnFn ?? spawn)(uv, args, {
          cwd: this.opts.voiceDir,
          env: {
            ...scrubbedEnv(),
            ...this.opts.extraEnv,
            // The one cache folder Node checked, so Python uses the same.
            HF_HUB_CACHE: hubCacheDir(this.opts.env),
            // Nothing leaves the Mac but the downloads themselves.
            HF_HUB_DISABLE_TELEMETRY: '1',
            DO_NOT_TRACK: '1',
          },
          stdio: ['ignore', 'pipe', 'pipe'],
          // Its own process group, so cancelling reaches Python under uv.
          detached: true,
        });
      } catch (err) {
        finish(showable(err instanceof Error ? err.message : String(err)));
        return;
      }
      this.child = child;
      createInterface({ input: child.stdout! }).on('line', (line) => {
        if (!line.startsWith('VO ')) return;
        let message: unknown;
        try {
          message = JSON.parse(line.slice(3));
        } catch {
          return;
        }
        if (typeof message !== 'object' || message === null) return;
        const fields = message as Record<string, unknown>;
        if (fields.event === 'error' && typeof fields.text === 'string')
          reported = showable(fields.text);
        else onMessage?.(fields);
      });
      createInterface({ input: child.stderr! }).on('line', (line) => {
        if (!line.trim()) return;
        tail.push(line);
        if (tail.length > STDERR_LINES) tail.shift();
      });
      child.on('error', (err) => finish(showable(err.message)));
      let failure: string | undefined;
      child.on('exit', (code, signal) => {
        if (code === 0) return;
        // uv may have died alone: make sure no Python is left of it.
        killGroup(child, true);
        failure = `it stopped (${signal ?? `exit code ${code}`})`;
      });
      // After the output is read: its last lines can arrive after the exit.
      child.on('close', () =>
        finish(
          failure === undefined
            ? undefined
            : (reported ??
                (tail.length > 0 ? showable(tail[tail.length - 1]) : failure)),
        ),
      );
    });
  }

  private set(state: VoiceSetupState): VoiceSetupState {
    this._state = state;
    this.emit('state', state);
    return state;
  }
}

// What to do when the speech engine was switched in Settings: restart voice
// if the new engine's model is there; if it isn't, stop voice and ask (voice
// was on); or stay quiet, so the screen doesn't take over Settings (the
// question comes when the user turns voice on).
export function afterEngineSwitch(
  ready: boolean,
  voiceActive: boolean,
): 'restart' | 'nothing' | 'ask' | 'quiet' {
  if (ready) return voiceActive ? 'restart' : 'nothing';
  return voiceActive ? 'ask' : 'quiet';
}
