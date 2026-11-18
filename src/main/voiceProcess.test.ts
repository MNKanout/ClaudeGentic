import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import { VoiceProcess, findUv, voiceEnv, type SpawnFn } from './voiceProcess';
import { tick } from './testing';

class FakeChild extends EventEmitter {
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
    });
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
});

describe('VoiceProcess', () => {
  it('runs bot.py with uv and passes the secret only in the environment', () => {
    const { voice, calls } = makeProcess();
    const { command, args, options } = calls[0];
    expect(command).toBe('/bin/uv');
    expect(args).toEqual(['run', '--frozen', 'python', 'bot.py']);
    expect(args.join(' ')).not.toContain(voice.secret);
    expect(options.cwd).toBe('/app/voice');
    expect(options.env.VO_SECRET).toBe(voice.secret);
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

  it('stops by closing stdin and sending SIGTERM, then SIGKILL if needed', async () => {
    vi.useFakeTimers();
    try {
      const { voice, child } = makeProcess();
      let stdinClosed = false;
      child.stdin.on('finish', () => (stdinClosed = true));
      const stopped = voice.stop();
      await vi.advanceTimersByTimeAsync(0);
      expect(stdinClosed).toBe(true);
      expect(child.signals).toEqual(['SIGTERM']);
      await vi.advanceTimersByTimeAsync(3000);
      expect(child.signals).toEqual(['SIGTERM', 'SIGKILL']);
      child.emit('exit', null, 'SIGKILL');
      await stopped;
      expect(voice.state.status).toBe('stopped');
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
});
