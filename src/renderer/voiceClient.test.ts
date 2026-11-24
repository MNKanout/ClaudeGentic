import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LocalMediaManager } from './localMedia';
import { type MicStatus, VoiceClient } from './voiceClient';

// Pipecat's client and transport are replaced by fakes that record how the
// window drives them and let the test fire their callbacks.
const pipecat = vi.hoisted(() => {
  class FakeTransport {
    static made: FakeTransport[] = [];
    constructor(public options: any) {
      FakeTransport.made.push(this);
    }
  }
  class FakeClient {
    static made: FakeClient[] = [];
    connectParams: any;
    micEnabled: boolean[] = [];
    disconnected = false;
    finishConnect!: () => void;
    failConnect!: (err: Error) => void;
    disconnectError?: Error;
    // Set to hold disconnect() open until the test resolves it.
    disconnectGate?: Promise<void>;
    constructor(public options: any) {
      FakeClient.made.push(this);
    }
    connect(params: any) {
      this.connectParams = params;
      return new Promise<void>((resolve, reject) => {
        this.finishConnect = resolve;
        this.failConnect = reject;
      });
    }
    enableMic(enable: boolean) {
      this.micEnabled.push(enable);
    }
    async disconnect() {
      this.disconnected = true;
      if (this.disconnectGate) await this.disconnectGate;
      if (this.disconnectError) throw this.disconnectError;
    }
  }
  return { FakeTransport, FakeClient };
});

vi.mock('@pipecat-ai/client-js', () => ({ PipecatClient: pipecat.FakeClient }));
vi.mock('@pipecat-ai/small-webrtc-transport', () => ({
  SmallWebRTCTransport: pipecat.FakeTransport,
}));

class FakeAudio {
  autoplay = false;
  muted = false;
  srcObject: unknown = null;
}

class FakeMediaStream {
  constructor(public tracks: unknown[] = []) {}
  getAudioTracks() {
    return this.tracks;
  }
  getTracks() {
    return this.tracks;
  }
}

const INFO = { url: 'http://127.0.0.1:4321', secret: 'a'.repeat(64) };
const micTrack = { kind: 'audio', enabled: true, stop() {} };

beforeEach(() => {
  pipecat.FakeClient.made = [];
  pipecat.FakeTransport.made = [];
  vi.stubGlobal('Audio', FakeAudio);
  vi.stubGlobal('MediaStream', FakeMediaStream);
  vi.stubGlobal('navigator', {
    mediaDevices: {
      getUserMedia: async () => new FakeMediaStream([micTrack]),
    },
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function makeClient() {
  const statuses: [MicStatus, string | undefined][] = [];
  const voice = new VoiceClient({
    onStatus: (status, detail) => statuses.push([status, detail]),
  });
  const player = (voice as unknown as { player: FakeAudio }).player;
  return { voice, statuses, player };
}

// Starts a connection and lets it finish.
async function connected(voice: VoiceClient) {
  const done = voice.connect(INFO);
  await vi.waitFor(() => expect(pipecat.FakeClient.made.length).toBe(1));
  const client = pipecat.FakeClient.made[0];
  client.finishConnect();
  await done;
  return { client, callbacks: client.options.callbacks };
}

describe('VoiceClient', () => {
  it('connects locally with the secret and the echo-cancelling mic', async () => {
    const { voice, statuses, player } = makeClient();
    const { client } = await connected(voice);
    const transport = pipecat.FakeTransport.made[0];
    expect(transport.options.iceServers).toEqual([]);
    expect(transport.options.mediaManager).toBeInstanceOf(LocalMediaManager);
    expect(client.options).toMatchObject({ enableMic: true, enableCam: false });
    const request = client.connectParams.webrtcRequestParams;
    expect(request.endpoint).toBe('http://127.0.0.1:4321/api/offer');
    expect(request.headers.get('Authorization')).toBe(`Bearer ${INFO.secret}`);
    expect(statuses.map(([s]) => s)).toEqual(['connecting', 'listening']);
    expect(player.autoplay).toBe(true);
  });

  it('reports a failed connection', async () => {
    const { voice, statuses } = makeClient();
    const done = voice.connect(INFO);
    await vi.waitFor(() => expect(pipecat.FakeClient.made.length).toBe(1));
    pipecat.FakeClient.made[0].failConnect(new Error('401 Unauthorized'));
    await done;
    expect(statuses.at(-1)).toEqual(['error', '401 Unauthorized']);
  });

  it('ignores the failure of a connection it already replaced', async () => {
    const { voice, statuses } = makeClient();
    const first = voice.connect(INFO);
    await vi.waitFor(() => expect(pipecat.FakeClient.made.length).toBe(1));
    const old = pipecat.FakeClient.made[0];
    const second = voice.connect({ ...INFO, url: 'http://127.0.0.1:5555' });
    await vi.waitFor(() => expect(pipecat.FakeClient.made.length).toBe(2));
    expect(old.disconnected).toBe(true);
    old.failConnect(new Error('aborted'));
    await first;
    expect(statuses.some(([s]) => s === 'error')).toBe(false);
    pipecat.FakeClient.made[1].finishConnect();
    await second;
    expect(statuses.at(-1)).toEqual(['listening', undefined]);
  });

  it("mutes the app's speech the moment the user talks, until it speaks again", async () => {
    const { voice, statuses, player } = makeClient();
    const { callbacks } = await connected(voice);
    callbacks.onBotStartedSpeaking();
    expect(player.muted).toBe(false);
    callbacks.onUserStartedSpeaking();
    expect(player.muted).toBe(true);
    callbacks.onBotStoppedSpeaking();
    callbacks.onUserStoppedSpeaking();
    expect(player.muted).toBe(true);
    callbacks.onBotStartedSpeaking();
    expect(player.muted).toBe(false);
    expect(statuses.slice(2).map(([s]) => s)).toEqual([
      'speaking',
      'hearing-you',
      'listening',
      'listening',
      'speaking',
    ]);
  });

  it("plays only the app's audio, never the user's own mic", async () => {
    const { voice, player } = makeClient();
    const done = voice.connect(INFO);
    await vi.waitFor(() => expect(pipecat.FakeClient.made.length).toBe(1));
    // The transport captures the mic before the tracks start.
    await pipecat.FakeTransport.made[0].options.mediaManager.connect();
    const { callbacks } = pipecat.FakeClient.made[0].options;
    callbacks.onTrackStarted(micTrack);
    callbacks.onTrackStarted({ kind: 'video' });
    expect(player.srcObject).toBeNull();
    const botTrack = { kind: 'audio' };
    callbacks.onTrackStarted(botTrack);
    expect((player.srcObject as FakeMediaStream).tracks).toEqual([botTrack]);
    pipecat.FakeClient.made[0].finishConnect();
    await done;
  });

  it('connects even where the mic level cannot be measured (the wave stays flat)', async () => {
    const { voice, statuses } = makeClient();
    // No AudioContext here, as when audio analysis is unavailable.
    expect(typeof globalThis.AudioContext).toBe('undefined');
    await connected(voice);
    expect(statuses.at(-1)?.[0]).toBe('listening');
    expect(voice.micLevel()).toBe(0);
  });

  it('reconnects when the voice process ends the session', async () => {
    vi.useFakeTimers();
    try {
      const { voice, statuses } = makeClient();
      const { callbacks } = await connected(voice);
      callbacks.onDisconnected();
      expect(statuses.at(-1)).toEqual(['connecting', 'Reconnecting…']);
      expect(pipecat.FakeClient.made).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(2000);
      expect(pipecat.FakeClient.made).toHaveLength(2);
      expect(pipecat.FakeClient.made[1].connectParams).toBeDefined();
      await voice.disconnect();
    } finally {
      vi.useRealTimers();
    }
  });

  it('ignores the disconnect of a connection it closed itself', async () => {
    vi.useFakeTimers();
    try {
      const { voice, statuses } = makeClient();
      const { callbacks } = await connected(voice);
      statuses.length = 0;
      await voice.disconnect();
      callbacks.onDisconnected();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(statuses).toEqual([]);
      expect(pipecat.FakeClient.made).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('disconnects quietly, even when the client fails to', async () => {
    const { voice, player } = makeClient();
    const { client, callbacks } = await connected(voice);
    callbacks.onTrackStarted({ kind: 'audio' });
    client.disconnectError = new Error('already closed');
    await voice.disconnect();
    expect(client.disconnected).toBe(true);
    expect(player.srcObject).toBeNull();
  });

  it('shows errors from the voice process', async () => {
    const { voice, statuses } = makeClient();
    const { callbacks } = await connected(voice);
    callbacks.onError({ data: { message: 'boom' } });
    expect(statuses.at(-1)).toEqual(['error', 'boom']);
    callbacks.onError({ data: { error: 'Output timed out' } });
    expect(statuses.at(-1)).toEqual(['error', 'Output timed out']);
    callbacks.onError({ data: { other: 1 } });
    expect(statuses.at(-1)).toEqual(['error', '{"other":1}']);
  });

  it('reports a lost connection after 3 s and recovers when it is back', async () => {
    vi.useFakeTimers();
    try {
      const { voice, statuses } = makeClient();
      await connected(voice);
      const transport = pipecat.FakeTransport.made[0] as any;
      transport.pc = { connectionState: 'connected' };
      await vi.advanceTimersByTimeAsync(3000);
      transport.pc = { connectionState: 'disconnected' };
      await vi.advanceTimersByTimeAsync(2000);
      expect(statuses.at(-1)?.[0]).toBe('listening');
      await vi.advanceTimersByTimeAsync(1000);
      expect(statuses.at(-1)?.[0]).toBe('error');
      expect(statuses.at(-1)?.[1]).toContain('Lost the connection');
      transport.pc = { connectionState: 'connected' };
      await vi.advanceTimersByTimeAsync(1000);
      expect(statuses.at(-1)?.[0]).toBe('listening');
      await voice.disconnect();
    } finally {
      vi.useRealTimers();
    }
  });

  // --- The connection watchdog's edge cases ---------------------------------

  // Fake timers, a finished connection, and its transport's peer connection.
  async function watched() {
    const made = makeClient();
    const { client } = await connected(made.voice);
    const transport = pipecat.FakeTransport.made[0] as any;
    transport.pc = { connectionState: 'connected' };
    made.statuses.length = 0;
    return { ...made, client, transport };
  }

  function lostReports(statuses: [MicStatus, string | undefined][]) {
    return statuses.filter(
      ([status, detail]) => status === 'error' && detail?.includes('Lost'),
    );
  }

  it('reports a long outage once, not every second', async () => {
    vi.useFakeTimers();
    try {
      const { voice, statuses, transport } = await watched();
      transport.pc = { connectionState: 'disconnected' };
      await vi.advanceTimersByTimeAsync(20_000);
      expect(statuses).toHaveLength(1);
      expect(lostReports(statuses)).toHaveLength(1);
      await voice.disconnect();
    } finally {
      vi.useRealTimers();
    }
  });

  it('lets a brief drop pass without changing the status', async () => {
    vi.useFakeTimers();
    try {
      const { voice, statuses, transport } = await watched();
      transport.pc = { connectionState: 'disconnected' };
      await vi.advanceTimersByTimeAsync(2000);
      transport.pc = { connectionState: 'connected' };
      await vi.advanceTimersByTimeAsync(10_000);
      expect(statuses).toEqual([]);
      await voice.disconnect();
    } finally {
      vi.useRealTimers();
    }
  });

  it('counts a missing peer connection as down', async () => {
    // The transport drops its peer connection (pc = null) when it gives up
    // or while it builds a new one.
    vi.useFakeTimers();
    try {
      const { voice, statuses, transport } = await watched();
      transport.pc = null;
      await vi.advanceTimersByTimeAsync(5000);
      expect(lostReports(statuses)).toHaveLength(1);
      await voice.disconnect();
    } finally {
      vi.useRealTimers();
    }
  });

  it('stops watching once disconnected', async () => {
    vi.useFakeTimers();
    try {
      const { voice, statuses, transport } = await watched();
      await voice.disconnect();
      transport.pc = { connectionState: 'closed' };
      await vi.advanceTimersByTimeAsync(20_000);
      expect(statuses).toEqual([]);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('watches only the newest connection after a reconnect', async () => {
    vi.useFakeTimers();
    try {
      const { voice, statuses, transport: first } = await watched();
      const again = voice.connect(INFO);
      await vi.waitFor(() => expect(pipecat.FakeClient.made.length).toBe(2));
      pipecat.FakeClient.made[1].finishConnect();
      await again;
      const second = pipecat.FakeTransport.made[1] as any;
      second.pc = { connectionState: 'connected' };
      first.pc = { connectionState: 'closed' }; // the replaced one is gone
      statuses.length = 0;
      await vi.advanceTimersByTimeAsync(10_000);
      expect(statuses).toEqual([]);

      second.pc = { connectionState: 'failed' };
      await vi.advanceTimersByTimeAsync(10_000);
      expect(lostReports(statuses)).toHaveLength(1);
      await voice.disconnect();
    } finally {
      vi.useRealTimers();
    }
  });

  it('retries a failed connection instead of watching it', async () => {
    vi.useFakeTimers();
    try {
      const { voice, statuses } = makeClient();
      const done = voice.connect(INFO);
      await vi.waitFor(() => expect(pipecat.FakeClient.made.length).toBe(1));
      pipecat.FakeClient.made[0].failConnect(new Error('offer timed out'));
      await done;
      expect(statuses.at(-1)).toEqual(['error', 'offer timed out']);
      expect(vi.getTimerCount()).toBe(1); // the retry, no watchdog
      await vi.advanceTimersByTimeAsync(2000);
      expect(pipecat.FakeClient.made).toHaveLength(2);
      await voice.disconnect();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('gives the connection request a timeout', async () => {
    // Without one, a hung voice process would leave the window "Connecting…".
    const { voice } = makeClient();
    const { client } = await connected(voice);
    expect(client.connectParams.webrtcRequestParams.timeout).toBeGreaterThan(0);
    await voice.disconnect();
  });
});

// --- Round 3: the reconnect loop ----------------------------------------------

describe('VoiceClient reconnect loop', () => {
  const INFO2 = { url: 'http://127.0.0.1:5555', secret: 'b'.repeat(64) };

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  // Lets pending promise callbacks run (connect() awaiting its teardown).
  async function settle() {
    await vi.advanceTimersByTimeAsync(0);
    for (let i = 0; i < 20; i++) await Promise.resolve();
  }

  async function advance(ms: number) {
    await vi.advanceTimersByTimeAsync(ms);
    await settle();
  }

  // How the real transport reports a failed connection: stop() fires
  // onDisconnected, then the connect() promise rejects.
  async function fail(client: any, message = 'Offer request failed') {
    client.options.callbacks.onDisconnected();
    client.failConnect(new Error(message));
    await settle();
  }

  const made = () => pipecat.FakeClient.made;
  const newest = () => made().at(-1)!;
  const live = () => made().filter((client) => !client.disconnected);
  const endpoint = (client: any) =>
    client.connectParams?.webrtcRequestParams.endpoint;

  it('retries once every 2 s, never faster, while attempts keep failing', async () => {
    const { voice } = makeClient();
    const { callbacks } = await connected(voice);
    // The session ends; the transport may say so more than once.
    callbacks.onDisconnected();
    callbacks.onDisconnected();
    expect(vi.getTimerCount()).toBe(1); // one retry, no watchdog

    await advance(1999);
    expect(made()).toHaveLength(1);
    await advance(1);
    expect(made()).toHaveLength(2);
    expect(newest().options.enableMic).toBe(true);

    // The voice process doesn't answer: every attempt fails at once.
    for (let attempt = 3; attempt <= 7; attempt++) {
      await fail(newest());
      expect(vi.getTimerCount()).toBe(1);
      await advance(1999);
      expect(made()).toHaveLength(attempt - 1);
      await advance(1);
      expect(made()).toHaveLength(attempt);
    }
    expect(new Set(made().map(endpoint))).toEqual(
      new Set([`${INFO.url}/api/offer`]),
    );
    // Each attempt replaced the one before: only the newest is still open.
    expect(live()).toEqual([newest()]);
    await voice.disconnect();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('stops retrying after disconnect() while waiting to retry', async () => {
    const { voice, statuses } = makeClient();
    const { callbacks } = await connected(voice);
    callbacks.onDisconnected();
    await voice.disconnect();
    statuses.length = 0;
    await advance(20_000);
    expect(made()).toHaveLength(1);
    expect(statuses).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('stops retrying after disconnect() during an attempt', async () => {
    const { voice, statuses } = makeClient();
    const { callbacks } = await connected(voice);
    callbacks.onDisconnected();
    await advance(2000);
    const attempt = newest();
    expect(made()).toHaveLength(2);
    await voice.disconnect();
    expect(attempt.disconnected).toBe(true);
    statuses.length = 0;
    await fail(attempt); // its late failure must not start the loop again
    await advance(20_000);
    expect(made()).toHaveLength(2);
    expect(statuses).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not reconnect when disconnect() comes while an attempt is closing the old client', async () => {
    const { voice, statuses } = makeClient();
    const { client, callbacks } = await connected(voice);
    let release!: () => void;
    client.disconnectGate = new Promise<void>((resolve) => (release = resolve));
    callbacks.onDisconnected();
    await advance(2000); // the retry starts and waits for the old client to close
    expect(client.disconnected).toBe(true);
    expect(made()).toHaveLength(1);

    await voice.disconnect(); // for example the voice process stopped
    statuses.length = 0;
    release();
    await advance(20_000);
    expect(made()).toHaveLength(1);
    expect(statuses).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a newer connect() replaces the address a pending retry would use', async () => {
    const { voice } = makeClient();
    const { callbacks } = await connected(voice);
    callbacks.onDisconnected(); // a retry to INFO is pending

    const second = voice.connect(INFO2); // the voice process moved
    await settle();
    newest().finishConnect();
    await second;
    await advance(10_000);
    expect(made().map(endpoint)).toEqual([
      `${INFO.url}/api/offer`,
      `${INFO2.url}/api/offer`,
    ]);

    // Its own drops are retried at the new address.
    newest().options.callbacks.onDisconnected();
    await advance(2000);
    expect(endpoint(newest())).toBe(`${INFO2.url}/api/offer`);
    await voice.disconnect();
  });

  it('a newer connect() supersedes a retry attempt in flight', async () => {
    const { voice, statuses } = makeClient();
    const { callbacks } = await connected(voice);
    callbacks.onDisconnected();
    await advance(2000);
    const attempt = newest(); // still connecting to INFO

    const second = voice.connect(INFO2);
    await settle();
    expect(attempt.disconnected).toBe(true);
    const current = newest();
    expect(endpoint(current)).toBe(`${INFO2.url}/api/offer`);
    current.finishConnect();
    await second;
    (pipecat.FakeTransport.made.at(-1) as any).pc = {
      connectionState: 'connected',
    };
    statuses.length = 0;

    await fail(attempt); // the superseded attempt fails late: ignored
    await advance(10_000);
    expect(made()).toHaveLength(3);
    expect(statuses).toEqual([]);
    expect(live()).toEqual([current]);
    await voice.disconnect();
  });

  it('keeps one connection when connect() is called twice in a row', async () => {
    const { voice } = makeClient();
    const first = voice.connect(INFO);
    const second = voice.connect(INFO2);
    await settle();
    // Only the newest call may end up with an open connection.
    expect(live().map(endpoint)).toEqual([`${INFO2.url}/api/offer`]);
    for (const client of live()) client.finishConnect();
    await Promise.all([first, second]);
    await voice.disconnect();
  });

  it('ignores a replaced connection that finishes connecting late', async () => {
    const { voice, statuses } = makeClient();
    const first = voice.connect(INFO);
    await settle();
    const old = newest();
    const second = voice.connect(INFO2);
    await settle();
    const current = newest();
    current.finishConnect();
    await second;
    const transport = pipecat.FakeTransport.made.at(-1) as any;
    transport.pc = { connectionState: 'connected' };
    statuses.length = 0;

    old.finishConnect(); // a late "bot ready" from the replaced connection
    await first;
    expect(statuses).toEqual([]);

    // The live connection is still watched.
    transport.pc = { connectionState: 'failed' };
    await advance(5000);
    expect(statuses.filter(([s]) => s === 'error')).toHaveLength(1);
    await voice.disconnect();
  });

  it('toggles mic mute immediately and preserves mute state across connects and reconnects', async () => {
    const { voice } = makeClient();
    voice.setMuted(true);
    expect(voice.isMuted()).toBe(true);

    const done = voice.connect(INFO);
    await settle();
    expect(newest().options.enableMic).toBe(false);
    newest().finishConnect();
    await done;

    // Unmute then re-mute while connected.
    voice.setMuted(false);
    expect(voice.isMuted()).toBe(false);
    voice.setMuted(true);
    expect(newest().micEnabled).toEqual([true, false]);

    // Reconnect keeps muted state on the newly constructed PipecatClient.
    newest().options.callbacks.onDisconnected();
    await advance(2000);
    expect(made()).toHaveLength(2);
    expect(newest().options.enableMic).toBe(false);
    await voice.disconnect();
  });

  it('handles mute toggled mid-connect and resets cleanly when unmuted after disconnect', async () => {
    const { voice } = makeClient();
    const pending = voice.connect(INFO);
    await settle();
    expect(newest().options.enableMic).toBe(true);

    // User clicks Mute while WebRTC connect() is still negotiating.
    voice.setMuted(true);
    expect(voice.isMuted()).toBe(true);
    expect(newest().micEnabled).toEqual([false]);

    newest().finishConnect();
    await pending;

    // Turning voice off resets mute so the next voice session starts live.
    await voice.disconnect();
    voice.setMuted(false);
    expect(voice.isMuted()).toBe(false);

    const next = voice.connect(INFO2);
    await settle();
    expect(newest().options.enableMic).toBe(true);
    newest().finishConnect();
    await next;
    await voice.disconnect();
  });
});
