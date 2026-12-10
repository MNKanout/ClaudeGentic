import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SpeechToText, VoiceSetupState } from '../shared/types';
import { tick } from './testing';
import {
  KOKORO_MODEL,
  SPEECH_MODELS,
  downloadBytes,
  snapshotDir,
} from './voiceModels';
import type { SpawnFn } from './voiceProcess';
import {
  VoiceSetup,
  afterEngineSwitch,
  defaultFreeBytes,
  showable,
} from './voiceSetup';

class FakeChild extends EventEmitter {
  pid: number | undefined = 4242;
  stdout = new PassThrough();
  stderr = new PassThrough();
  signals: string[] = [];
  kill(signal: string) {
    this.signals.push(signal);
    return true;
  }
  // The process ends and its output is closed.
  end(code: number | null, signal: string | null = null) {
    this.stdout.end();
    this.stderr.end();
    this.emit('exit', code, signal);
    this.emit('close', code, signal);
  }
}

function fakeSpawn() {
  const children: FakeChild[] = [];
  const calls: { command: string; args: string[]; options: any }[] = [];
  const spawnFn = ((command: string, args: string[], options: unknown) => {
    const child = new FakeChild();
    children.push(child);
    calls.push({ command, args, options });
    return child;
  }) as unknown as SpawnFn;
  return { spawnFn, children, calls };
}

const dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'vo-setup-'));
  dirs.push(dir);
  return dir;
}

const touch = (file: string) => {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, '');
};

// A home for the Python environment and the model cache, on real temp folders.
function layout() {
  const root = tempDir();
  return {
    envDir: path.join(root, 'voice-env'),
    stateDir: path.join(root, 'data'),
    cache: path.join(root, 'hub'),
    makeEnv: () => touch(path.join(root, 'voice-env', 'pyvenv.cfg')),
    makeModels: (stt: SpeechToText = 'parakeet') => {
      for (const model of [SPEECH_MODELS[stt], KOKORO_MODEL])
        for (const file of model.files)
          touch(path.join(snapshotDir(path.join(root, 'hub'), model), file));
    },
  };
}

function makeSetup(
  where: ReturnType<typeof layout>,
  extra: Partial<ConstructorParameters<typeof VoiceSetup>[0]> = {},
  stt: SpeechToText = 'parakeet',
) {
  const fake = fakeSpawn();
  const setup = new VoiceSetup({
    voiceDir: '/app/voice',
    envDir: where.envDir,
    stateDir: where.stateDir,
    speechToText: () => stt,
    spawnFn: fake.spawnFn,
    locateUv: () => '/bin/uv',
    freeBytes: () => 50_000_000_000,
    env: { HF_HUB_CACHE: where.cache },
    ...extra,
  });
  const states: VoiceSetupState[] = [];
  setup.on('state', (state: VoiceSetupState) => states.push(state));
  return { setup, states, ...fake };
}

beforeEach(() => {
  // Killing the group is mocked: the fake children have no real process.
  vi.spyOn(process, 'kill').mockImplementation(() => true);
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

describe('check', () => {
  it('is ready when the environment and the pinned models are there', () => {
    const where = layout();
    where.makeEnv();
    where.makeModels();
    const { setup, calls } = makeSetup(where);
    expect(setup.check()).toEqual({ status: 'ready' });
    expect(calls).toEqual([]); // looked at files only
  });

  it('needs setup when the environment is missing, with the size and free space', () => {
    const where = layout();
    where.makeModels();
    const { setup } = makeSetup(where);
    expect(setup.check()).toEqual({
      status: 'needed',
      total: downloadBytes('parakeet'),
      freeBytes: 50_000_000_000,
    });
  });

  it('needs setup when a model file is missing, per engine', () => {
    const where = layout();
    where.makeEnv();
    where.makeModels('parakeet');
    expect(makeSetup(where).setup.check().status).toBe('ready');
    // Whisper is chosen but only Parakeet is downloaded.
    expect(makeSetup(where, {}, 'whisper').setup.check()).toMatchObject({
      status: 'needed',
      total: downloadBytes('whisper'),
    });
    where.makeModels('whisper');
    expect(makeSetup(where, {}, 'whisper').setup.check().status).toBe('ready');
  });

  it('needs setup when one Kokoro voice is missing', () => {
    const where = layout();
    where.makeEnv();
    for (const model of [SPEECH_MODELS.parakeet, KOKORO_MODEL])
      for (const file of model.files.filter(
        (f) => f !== 'voices/af_heart.safetensors',
      ))
        touch(path.join(snapshotDir(where.cache, model), file));
    expect(makeSetup(where).setup.check().status).toBe('needed');
  });

  it('leaves out the free space when it cannot be read', () => {
    const where = layout();
    const { setup } = makeSetup(where, { freeBytes: () => undefined });
    expect(setup.check()).toEqual({
      status: 'needed',
      total: downloadBytes('parakeet'),
    });
  });
});

describe('run', () => {
  it('installs the packages, then downloads the models, and ends ready', async () => {
    const where = layout();
    const { setup, states, calls, children } = makeSetup(where, {
      extraEnv: { UV_PROJECT_ENVIRONMENT: '/data/voice-env', VO_PACKAGED: '1' },
      noDev: true,
    });
    setup.check();
    const done = setup.run();
    expect(calls).toHaveLength(1);
    expect(calls[0].command).toBe('/bin/uv');
    expect(calls[0].args).toEqual(['sync', '--frozen', '--no-dev']);
    expect(calls[0].options.cwd).toBe('/app/voice');
    expect(calls[0].options.detached).toBe(true);
    expect(calls[0].options.env.UV_PROJECT_ENVIRONMENT).toBe('/data/voice-env');
    expect(setup.state).toMatchObject({
      status: 'running',
      step: 'packages',
      text: 'Installing Python and voice packages…',
    });

    // The packages are in: the environment exists, then the models start.
    where.makeEnv();
    children[0].end(0);
    await tick();
    expect(calls).toHaveLength(2);
    expect(calls[1].args).toEqual([
      'run',
      '--frozen',
      '--exact',
      '--no-dev',
      'python',
      'models.py',
      '--progress',
      'parakeet',
    ]);
    expect(setup.state).toMatchObject({
      status: 'running',
      step: 'models',
      text: 'Downloading speech models…',
      bytes: 0,
      total: downloadBytes('parakeet'),
    });

    children[1].stdout.write(
      'VO {"event":"progress","bytes":1000,"total":2850786604}\n',
    );
    await tick();
    expect(setup.state).toMatchObject({
      step: 'models',
      bytes: 1000,
      total: 2850786604,
    });

    where.makeModels();
    children[1].stdout.write('VO {"event":"done"}\n');
    children[1].end(0);
    await done;
    expect(setup.state).toEqual({ status: 'ready' });
    expect(states[0].status).toBe('needed');
    expect(states.at(-1)).toEqual({ status: 'ready' });
  });

  it('runs the same commands without --no-dev in development', async () => {
    const where = layout();
    const { setup, calls, children } = makeSetup(where, {}, 'whisper');
    const done = setup.run();
    children[0].end(0);
    await tick();
    children[1].end(0);
    await done;
    expect(calls[0].args).toEqual(['sync', '--frozen']);
    expect(calls[1].args).toEqual([
      'run',
      '--frozen',
      '--exact',
      'python',
      'models.py',
      '--progress',
      'whisper',
    ]);
  });

  it('keeps secrets out of what it starts, and telemetry off', async () => {
    const where = layout();
    vi.stubEnv('ANTHROPIC_API_KEY', 'sk-ant');
    vi.stubEnv('HF_TOKEN', 'hf_x');
    vi.stubEnv('HF_HUB_DISABLE_TELEMETRY', '0');
    const { setup, calls } = makeSetup(where);
    void setup.run();
    const env = calls[0].options.env;
    expect(env).not.toHaveProperty('ANTHROPIC_API_KEY');
    expect(env).not.toHaveProperty('HF_TOKEN');
    expect(env.HF_HUB_DISABLE_TELEMETRY).toBe('1');
    vi.unstubAllEnvs();
  });

  it('is not ready after an interrupted package install, even with pyvenv.cfg', async () => {
    const where = layout();
    where.makeModels();
    const { setup, children } = makeSetup(where);
    const done = setup.run();
    where.makeEnv(); // uv made the environment, then was stopped
    setup.cancel();
    children[0].end(null, 'SIGKILL');
    await done;
    expect(setup.state.status).toBe('needed');
  });

  it('can be retried after an error', async () => {
    const where = layout();
    const { setup, children, calls } = makeSetup(where);
    let done = setup.run();
    children[0].stderr.write('error: network down\n');
    children[0].end(2);
    await done;
    expect(setup.state).toMatchObject({
      status: 'error',
      text: 'Installing the voice packages failed: error: network down',
      freeBytes: 50_000_000_000,
    });
    where.makeEnv();
    where.makeModels();
    done = setup.run();
    expect(calls).toHaveLength(2);
    children[1].end(0);
    await tick();
    children[2].end(0);
    await done;
    expect(setup.state.status).toBe('ready');
  });

  it("shows the models step's own error", async () => {
    const where = layout();
    const { setup, children } = makeSetup(where);
    const done = setup.run();
    children[0].end(0);
    await tick();
    children[1].stdout.write(
      'VO {"event":"error","text":"Speech models are not available: offline"}\n',
    );
    children[1].stderr.write('Traceback...\n');
    children[1].end(1);
    await done;
    expect(setup.state).toMatchObject({
      status: 'error',
      text: 'Downloading the speech models failed: Speech models are not available: offline',
    });
  });

  it('reports a clean exit with files still missing as an error', async () => {
    const where = layout();
    const { setup, children } = makeSetup(where);
    const done = setup.run();
    children[0].end(0);
    await tick();
    children[1].end(0);
    await done;
    expect(setup.state).toMatchObject({
      status: 'error',
      text: 'Setup finished, but some files are still missing.',
    });
  });

  it('does not put a URL password or a long error into the text', async () => {
    const where = layout();
    const { setup, children } = makeSetup(where);
    const done = setup.run();
    children[0].stderr.write(
      `error: https://user:hunter2@example.com/simple ${'x'.repeat(500)}\n`,
    );
    children[0].end(1);
    await done;
    expect(setup.state.text).not.toContain('hunter2');
    expect(setup.state.text!.length).toBeLessThan(400);
  });

  it('ignores garbage and out-of-range progress lines', async () => {
    const where = layout();
    const { setup, children } = makeSetup(where);
    void setup.run();
    children[0].end(0);
    await tick();
    const child = children[1];
    for (const line of [
      'plain output',
      'VO not json',
      'VO "progress"',
      'VO {"event":"progress","bytes":"5","total":10}',
      'VO {"event":"progress","bytes":-5,"total":10}',
      'VO {"event":"progress","bytes":5,"total":0}',
    ])
      child.stdout.write(`${line}\n`);
    await tick();
    expect(setup.state).toMatchObject({ step: 'models', bytes: 0 });
    child.stdout.write(
      'VO {"event":"progress","bytes":99999999999,"total":10}\n',
    );
    await tick();
    // The size shown is the app's own table's, whatever Python says.
    expect(setup.state).toMatchObject({
      bytes: downloadBytes('parakeet'),
      total: downloadBytes('parakeet'),
    });
  });

  it('cancel kills the whole process group and goes back to needed', async () => {
    const where = layout();
    const { setup, children } = makeSetup(where);
    const done = setup.run();
    setup.cancel();
    expect(process.kill).toHaveBeenCalledWith(-4242, 'SIGKILL');
    children[0].end(null, 'SIGKILL');
    await done;
    expect(setup.state.status).toBe('needed');
    expect(children).toHaveLength(1); // the models step never started
  });

  it('cancel during the download goes back to needed, and nothing is shown as an error', async () => {
    const where = layout();
    const { setup, children } = makeSetup(where);
    const done = setup.run();
    children[0].end(0);
    await tick();
    setup.cancel();
    children[1].end(null, 'SIGKILL');
    await done;
    expect(setup.state.status).toBe('needed');
  });

  it('does nothing when cancelled while idle, or run twice at once', () => {
    const where = layout();
    const { setup, calls } = makeSetup(where);
    setup.cancel();
    void setup.run();
    void setup.run();
    expect(calls).toHaveLength(1);
    expect(setup.check().status).toBe('running');
  });

  it('reports a missing uv: damaged install when packaged, else how to get it', async () => {
    const where = layout();
    const packaged = makeSetup(where, {
      locateUv: () => undefined,
      bundledUv: '/r/bin/uv',
    });
    await packaged.setup.run();
    expect(packaged.setup.state.text).toContain('installation is damaged');
    const dev = makeSetup(where, { locateUv: () => undefined });
    await dev.setup.run();
    expect(dev.setup.state.text).toContain('uv was not found');
    expect(dev.calls).toEqual([]);
  });

  it('reports a program that could not start', async () => {
    const where = layout();
    const { setup, children } = makeSetup(where);
    const done = setup.run();
    children[0].pid = undefined;
    children[0].emit('error', new Error('spawn /bin/uv EACCES'));
    await done;
    expect(setup.state).toMatchObject({
      status: 'error',
      text: 'Installing the voice packages failed: spawn /bin/uv EACCES',
    });
  });
});

describe('defaultFreeBytes', () => {
  it('asks the nearest existing folder when the data folder is not made yet', () => {
    const missing = path.join(tempDir(), 'not', 'yet', 'made');
    expect(defaultFreeBytes(missing)).toBeGreaterThan(0);
  });
});

describe('afterEngineSwitch', () => {
  it('restarts voice only when the new model is there and voice is on', () => {
    expect(afterEngineSwitch(true, true)).toBe('restart');
    expect(afterEngineSwitch(true, false)).toBe('nothing');
  });

  it('stops voice and asks when it was on, stays quiet when it was off', () => {
    expect(afterEngineSwitch(false, true)).toBe('ask');
    expect(afterEngineSwitch(false, false)).toBe('quiet');
  });
});

describe('showable', () => {
  it('drops signed query strings and passwords from URLs', () => {
    const text = showable(
      'GET https://user:pw@cdn.example.com/f.bin?X-Amz-Signature=abc123&x=1 failed',
    );
    expect(text).toBe('GET https://cdn.example.com/f.bin failed');
    expect(showable('see https://a.b/c#frag now')).toBe(
      'see https://a.b/c now',
    );
  });
});

describe('run, repair', () => {
  it('a cancelled repair on a working install stays ready', async () => {
    const where = layout();
    where.makeEnv();
    where.makeModels();
    const { setup, children } = makeSetup(where);
    expect(setup.check().status).toBe('ready');
    const done = setup.run();
    setup.cancel();
    children[0].end(null, 'SIGKILL');
    await done;
    expect(setup.state).toEqual({ status: 'ready' });
  });
});

describe('run, unexpected errors and the cache', () => {
  it('ends in an error, not stuck running, when something throws', async () => {
    const where = layout();
    // A file where the data folder should be: preparing the setup throws.
    mkdirSync(path.dirname(where.stateDir), { recursive: true });
    writeFileSync(where.stateDir, '');
    const { setup, calls } = makeSetup(where);
    await setup.run();
    expect(setup.state.status).toBe('error');
    expect(calls).toEqual([]);
  });

  it('gives Python the cache folder it checked', async () => {
    const where = layout();
    const { setup, calls } = makeSetup(where);
    void setup.run();
    expect(calls[0].options.env.HF_HUB_CACHE).toBe(where.cache);
  });

  it('does not kill a group after its child has exited', async () => {
    const where = layout();
    const { setup, children } = makeSetup(where);
    const done = setup.run();
    Object.assign(children[0], { exitCode: 0, signalCode: null });
    setup.cancel();
    expect(process.kill).not.toHaveBeenCalled();
    children[0].end(null, 'SIGKILL');
    await done;
  });
});
