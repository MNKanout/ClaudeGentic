import { EventEmitter } from 'node:events';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { VoiceProcess, findUv, voiceEnv, type SpawnFn } from './voiceProcess';
import { tick } from './testing';

class FakeChild extends EventEmitter {
  // Node leaves pid undefined when the process could not be spawned.
  pid: number | undefined = 4242;
  stdin = new PassThrough();
  stdout = new PassThrough();
  stderr = new PassThrough();
  signals: string[] = [];
  kill(signal: string) {
    this.signals.push(signal);
    return true;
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

function makeProcess() {
  const fake = fakeSpawn();
  const voice = new VoiceProcess({
    voiceDir: '/app/voice',
    allowedOrigin: 'http://localhost:5173',
    spawnFn: fake.spawnFn,
    locateUv: () => '/bin/uv',
  });
  voice.start();
  return { voice, ...fake, child: fake.children[0] };
}

describe('voiceEnv', () => {
  it('omits the voice when none is set, and the launch secret always wins', () => {
    const env = voiceEnv('launch-secret', 'null', undefined, {
      PATH: '/bin',
      VO_SECRET: 'inherited',
    });
    expect(env.VO_SECRET).toBe('launch-secret');
    expect(env).not.toHaveProperty('VO_KOKORO_VOICE');
  });

  it('drops Anthropic and Claude variables and adds the launch settings', () => {
    const env = voiceEnv('secret', 'null', 'af_heart', {
      PATH: '/bin',
      ANTHROPIC_API_KEY: 'sk-ant',
      CLAUDE_CODE_OAUTH_TOKEN: 'tok',
    });
    expect(env).toEqual({
      PATH: '/bin',
      VO_SECRET: 'secret',
      VO_ALLOWED_ORIGIN: 'null',
      VO_PORT: '0',
      VO_KOKORO_VOICE: 'af_heart',
      ORT_DISABLE_TELEMETRY: '1',
      HF_HUB_DISABLE_TELEMETRY: '1',
      DO_NOT_TRACK: '1',
    });
  });

  it("keeps telemetry off even when the app's own environment turns it on", () => {
    const env = voiceEnv('secret', 'null', undefined, {
      ORT_DISABLE_TELEMETRY: '0',
      HF_HUB_DISABLE_TELEMETRY: '0',
      DO_NOT_TRACK: '0',
    });
    expect(env.ORT_DISABLE_TELEMETRY).toBe('1');
    expect(env.HF_HUB_DISABLE_TELEMETRY).toBe('1');
    expect(env.DO_NOT_TRACK).toBe('1');
  });
});

describe('voiceEnv, other credentials', () => {
  const everyday = {
    PATH: '/usr/bin:/bin',
    HOME: '/Users/me',
    USER: 'me',
    LOGNAME: 'me',
    SHELL: '/bin/zsh',
    LANG: 'en_US.UTF-8',
    TMPDIR: '/var/folders/x/T/',
    SSH_AUTH_SOCK: '/tmp/agent.sock',
    // Contains TOKEN but does not end with it: a setting, not a credential.
    TOKENIZERS_PARALLELISM: 'false',
    UV_CACHE_DIR: '/Users/me/.cache/uv',
  };

  it('strips keys, tokens, secrets and passwords for other services', () => {
    const env = voiceEnv('launch', 'null', undefined, {
      ...everyday,
      OPENAI_API_KEY: 'sk-x',
      GH_TOKEN: 'ghp_x',
      HF_TOKEN: 'hf_x',
      NPM_TOKEN: 'npm_x',
      AWS_SESSION_TOKEN: 'aws_x',
      CLIENT_SECRET: 'cs_x',
      DB_PASSWORD: 'pw_x',
      github_token: 'lower_x', // the match ignores case
      'npm_config_//registry.npmjs.org/:_authToken': 'npm_y',
    });
    for (const name of [
      'OPENAI_API_KEY',
      'GH_TOKEN',
      'HF_TOKEN',
      'NPM_TOKEN',
      'AWS_SESSION_TOKEN',
      'CLIENT_SECRET',
      'DB_PASSWORD',
      'github_token',
      'npm_config_//registry.npmjs.org/:_authToken',
    ])
      expect(env).not.toHaveProperty([name]);
    expect(Object.values(env).join(' ')).not.toMatch(/_x|_y/);
  });

  it('keeps everyday variables like PATH and HOME', () => {
    const env = voiceEnv('launch', 'null', undefined, everyday);
    expect(env).toMatchObject(everyday);
  });

  it('replaces an inherited VO_SECRET with the launch secret', () => {
    const env = voiceEnv('launch-secret', 'http://localhost:5173', 'af_bella', {
      ...everyday,
      VO_SECRET: 'inherited',
      VO_ALLOWED_ORIGIN: 'http://evil.example',
      VO_PORT: '8080',
    });
    expect(env.VO_SECRET).toBe('launch-secret');
    expect(env.VO_ALLOWED_ORIGIN).toBe('http://localhost:5173');
    expect(env.VO_PORT).toBe('0');
    expect(env.VO_KOKORO_VOICE).toBe('af_bella');
  });

  it('still drops Anthropic and Claude variables that are not credentials', () => {
    const env = voiceEnv('s', 'null', undefined, {
      ...everyday,
      ANTHROPIC_BASE_URL: 'https://proxy.example',
      CLAUDE_CONFIG_DIR: '/x',
      CLAUDECODE: '1',
    });
    expect(Object.keys(env).some((k) => /^(ANTHROPIC_|CLAUDE)/.test(k))).toBe(
      false,
    );
  });

  it('does not modify the environment it reads', () => {
    const source = { ...everyday, OPENAI_API_KEY: 'sk-x' };
    voiceEnv('s', 'null', undefined, source);
    expect(source.OPENAI_API_KEY).toBe('sk-x');
  });

  // Credential names that don't end in API_KEY, TOKEN, SECRET or PASSWORD.
  it.each([
    'AWS_SECRET_ACCESS_KEY',
    'STRIPE_SECRET_KEY',
    'GOOGLE_APPLICATION_CREDENTIALS',
    'SSH_PRIVATE_KEY',
  ])('strips %s too', (name) => {
    const env = voiceEnv('s', 'null', undefined, { ...everyday, [name]: 'x' });
    expect(env).not.toHaveProperty([name]);
  });
});

describe('findUv', () => {
  it('prefers the standard install locations, then PATH', () => {
    expect(findUv((p) => p === '/opt/homebrew/bin/uv', '')).toBe(
      '/opt/homebrew/bin/uv',
    );
    expect(findUv((p) => p === '/custom/uv', '/x:/custom')).toBe('/custom/uv');
    expect(findUv(() => false, '/x')).toBeUndefined();
  });

  it('checks the user install before Homebrew', () => {
    expect(findUv(() => true, '/x')).toBe(
      path.join(os.homedir(), '.local', 'bin', 'uv'),
    );
  });
});

describe('VoiceProcess', () => {
  // A forced stop signals the child's process group with process.kill. The
  // fake children have made-up pids, so the real call must never run here:
  // it could SIGKILL some unrelated process group on this machine.
  let processKill: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    processKill = vi.spyOn(process, 'kill').mockImplementation(() => true);
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('runs bot.py with uv and passes the secret only in the environment', () => {
    const { voice, calls } = makeProcess();
    const { command, args, options } = calls[0];
    expect(command).toBe('/bin/uv');
    expect(args).toEqual(['run', '--frozen', 'python', 'bot.py']);
    expect(args.join(' ')).not.toContain(voice.secret);
    expect(options.cwd).toBe('/app/voice');
    expect(options.env.VO_SECRET).toBe(voice.secret);
    expect(options.env.ORT_DISABLE_TELEMETRY).toBe('1');
    expect(options.detached).toBe(true);
    expect(voice.secret).toMatch(/^[0-9a-f]{64}$/);
    expect(voice.state.status).toBe('starting');
  });

  it('follows status, ready and error events', async () => {
    const { voice, child } = makeProcess();
    const states: string[] = [];
    voice.on('state', (s) => states.push(s.status));
    child.stdout.write('VO {"event":"status","text":"Loading"}\n');
    child.stdout.write('some log line\n');
    child.stdout.write('VO not json\n');
    await tick();
    expect(voice.state).toEqual({ status: 'starting', text: 'Loading' });
    expect(voice.connectInfo()).toBeUndefined();

    child.stdout.write('VO {"event":"ready","port":4321}\n');
    await tick();
    expect(voice.connectInfo()).toEqual({
      url: 'http://127.0.0.1:4321',
      secret: voice.secret,
    });

    child.stdout.write('VO {"event":"error","text":"No models"}\n');
    await tick();
    expect(voice.state).toEqual({ status: 'error', text: 'No models' });
    expect(states).toEqual(['starting', 'ready', 'error']);
  });

  it('reports an unexpected exit as an error', () => {
    const { voice, child } = makeProcess();
    child.emit('exit', 1, null);
    expect(voice.state.status).toBe('error');
    expect(voice.state.text).toContain('exit code 1');
    expect(voice.running).toBe(false);
  });

  it('stops by closing stdin and sending SIGTERM, then SIGKILL to the whole group', async () => {
    vi.useFakeTimers();
    try {
      const { voice, child } = makeProcess();
      let stdinClosed = false;
      child.stdin.on('finish', () => (stdinClosed = true));
      const stopped = voice.stop();
      await vi.advanceTimersByTimeAsync(0);
      expect(stdinClosed).toBe(true);
      expect(child.signals).toEqual(['SIGTERM']);
      await vi.advanceTimersByTimeAsync(2999);
      expect(processKill).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      // uv's whole process group (a negative pid), so Python dies with it.
      expect(processKill).toHaveBeenCalledExactlyOnceWith(-4242, 'SIGKILL');
      expect(child.signals).toEqual(['SIGTERM']);
      child.emit('exit', null, 'SIGKILL');
      await stopped;
      expect(voice.state.status).toBe('stopped');
    } finally {
      vi.useRealTimers();
    }
  });

  it('falls back to killing uv alone when its group cannot be signalled', async () => {
    vi.useFakeTimers();
    try {
      processKill.mockImplementation(() => {
        throw Object.assign(new Error('kill ESRCH'), { code: 'ESRCH' });
      });
      const { voice, child } = makeProcess();
      const stopped = voice.stop();
      await vi.advanceTimersByTimeAsync(3000);
      expect(processKill).toHaveBeenCalledWith(-4242, 'SIGKILL');
      expect(child.signals).toEqual(['SIGTERM', 'SIGKILL']);
      child.emit('exit', null, 'SIGKILL');
      await stopped;
      expect(voice.state.status).toBe('stopped');
    } finally {
      vi.useRealTimers();
    }
  });

  it('never signals a process group for a child without a pid', async () => {
    // process.kill(-undefined) would be NaN; never guess a group.
    vi.useFakeTimers();
    try {
      const { voice, child } = makeProcess();
      child.pid = undefined;
      const stopped = voice.stop();
      await vi.advanceTimersByTimeAsync(3000);
      expect(processKill).not.toHaveBeenCalled();
      expect(child.signals).toEqual(['SIGTERM', 'SIGKILL']);
      child.emit('exit', null, 'SIGKILL');
      await stopped;
    } finally {
      vi.useRealTimers();
    }
  });

  it('shows an error when uv cannot be found', () => {
    const fake = fakeSpawn();
    const voice = new VoiceProcess({
      voiceDir: '/app/voice',
      allowedOrigin: 'null',
      spawnFn: fake.spawnFn,
      locateUv: () => undefined,
    });
    voice.start();
    expect(voice.state.status).toBe('error');
    expect(voice.state.text).toContain('uv was not found');
    expect(fake.calls).toHaveLength(0);
  });

  it('starts only one process at a time', () => {
    const { voice, calls } = makeProcess();
    voice.start();
    expect(calls).toHaveLength(1);
  });

  it('ignores ready events without a numeric port, and unknown events', async () => {
    const { voice, child } = makeProcess();
    child.stdout.write('VO {"event":"ready","port":"4321"}\n');
    child.stdout.write('VO {"event":"ready"}\n');
    child.stdout.write('VO {"event":"something-else","text":"x"}\n');
    await tick();
    expect(voice.state.status).toBe('starting');
    expect(voice.connectInfo()).toBeUndefined();
  });

  it('ignores event lines whose JSON is not an object', async () => {
    const { voice, child } = makeProcess();
    child.stdout.write('VO null\n');
    child.stdout.write('VO 42\n');
    child.stdout.write('VO "ready"\n');
    child.stdout.write('VO {"event":"ready","port":4321}\n');
    await tick();
    expect(voice.state).toEqual({ status: 'ready', port: 4321 });
  });

  it("keeps the voice process's own error when it then exits", async () => {
    // The missing-models path: bot.py prints the reason, then exits 1.
    const { voice, child } = makeProcess();
    child.stdout.write(
      'VO {"event":"error","text":"Speech models are not available"}\n',
    );
    await tick();
    child.emit('exit', 1, null);
    expect(voice.state).toEqual({
      status: 'error',
      text: 'Speech models are not available',
    });
    expect(voice.running).toBe(false);
  });

  it('names the signal when the process is killed from outside', () => {
    const { voice, child } = makeProcess();
    child.emit('exit', null, 'SIGSEGV');
    expect(voice.state.text).toContain('SIGSEGV');
  });

  it('can start again after an unexpected exit', () => {
    const { voice, child, calls } = makeProcess();
    child.emit('exit', 1, null);
    voice.start();
    expect(calls).toHaveLength(2);
    expect(voice.state.status).toBe('starting');
    expect(voice.running).toBe(true);
  });

  it('stops without SIGKILL when the process exits in time', async () => {
    vi.useFakeTimers();
    try {
      const { voice, child } = makeProcess();
      const states: string[] = [];
      voice.on('state', (s) => states.push(s.status));
      const stopped = voice.stop();
      expect(child.signals).toEqual(['SIGTERM']);
      child.emit('exit', 0, null);
      await stopped;
      await vi.advanceTimersByTimeAsync(5000);
      expect(child.signals).toEqual(['SIGTERM']);
      expect(processKill).not.toHaveBeenCalled();
      expect(states).toEqual(['stopped']);
      expect(voice.running).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('resolves stop() at once when nothing is running', async () => {
    const fake = fakeSpawn();
    const voice = new VoiceProcess({
      voiceDir: '/app/voice',
      allowedOrigin: 'null',
      spawnFn: fake.spawnFn,
      locateUv: () => '/bin/uv',
    });
    await voice.stop();
    expect(voice.state.status).toBe('stopped');
  });

  it('starts cleanly again after a stop', async () => {
    const { voice, child, children } = makeProcess();
    const stopped = voice.stop();
    child.emit('exit', 0, null);
    await stopped;
    voice.start();
    expect(children).toHaveLength(2);
    // A later crash of the new process is an error again, not a stop.
    children[1].emit('exit', 1, null);
    expect(voice.state.status).toBe('error');
  });

  it('forgets a process that could not be spawned', async () => {
    // Node emits 'error' and never 'exit' when spawning fails (ENOENT,
    // EACCES, a missing cwd). The app must still be able to quit and retry.
    const { voice, child, calls } = makeProcess();
    child.pid = undefined;
    child.emit(
      'error',
      Object.assign(new Error('spawn /bin/uv EACCES'), { code: 'EACCES' }),
    );
    expect(voice.state.status).toBe('error');
    expect(voice.state.text).toContain('EACCES');
    expect(voice.running).toBe(false);
    await voice.stop(); // must not wait for an 'exit' that never comes
    voice.start();
    expect(calls).toHaveLength(2);
  });

  it('keeps tracking a running process after an error event', () => {
    // 'error' can also mean a signal could not be delivered to a live child.
    const { voice, child } = makeProcess();
    child.emit('error', new Error('kill EPERM'));
    expect(voice.running).toBe(true);
  });
});

// A real process tree, as `uv run python bot.py` makes: a parent that ignores
// SIGTERM and a child of its own. Only killing the whole group reaches the
// child; killing the parent alone would leave it running (the orphaned-Python
// bug). The stand-in for uv reports its child's pid as a status event.
describe.skipIf(process.platform === 'win32')(
  'VoiceProcess, real processes',
  () => {
    const FAKE_UV = `#!/bin/sh
trap '' TERM
sleep 30 &
echo "VO {\\"event\\":\\"status\\",\\"text\\":\\"$!\\"}"
wait
`;
    const realSetTimeout = globalThis.setTimeout;
    const sleep = (ms: number) =>
      new Promise((resolve) => realSetTimeout(resolve, ms));

    function alive(pid: number): boolean {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    }

    it('a forced stop kills the child of the process it started', async () => {
      const dir = mkdtempSync(path.join(os.tmpdir(), 'vo-fake-uv-'));
      const uv = path.join(dir, 'uv');
      writeFileSync(uv, FAKE_UV);
      chmodSync(uv, 0o755);
      let grandchild: number | undefined;
      // Only the 3 s grace period is faked; the processes are real.
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        const voice = new VoiceProcess({
          voiceDir: dir,
          allowedOrigin: 'null',
          locateUv: () => uv,
        });
        voice.start();
        for (
          let i = 0;
          i < 100 && voice.state.text?.match(/^\d+$/) == null;
          i++
        )
          await sleep(20);
        grandchild = Number(voice.state.text);
        expect(grandchild).toBeGreaterThan(0);
        expect(alive(grandchild)).toBe(true);

        const stopped = voice.stop();
        await sleep(200);
        expect(voice.running).toBe(true); // SIGTERM was ignored
        await vi.advanceTimersByTimeAsync(3000); // the grace period ends
        await stopped;
        for (let i = 0; i < 50 && alive(grandchild); i++) await sleep(20);
        expect(alive(grandchild)).toBe(false);
      } finally {
        vi.useRealTimers();
        if (grandchild && alive(grandchild))
          process.kill(grandchild, 'SIGKILL');
        rmSync(dir, { recursive: true, force: true });
      }
    });
  },
);
