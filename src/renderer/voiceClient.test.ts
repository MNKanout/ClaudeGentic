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

  it('keeps the mute across connections', async () => {
    const { voice } = makeClient();
    voice.setMuted(true);
    const { client } = await connected(voice);
    expect(client.options.enableMic).toBe(false);
    voice.setMuted(false);
    expect(client.micEnabled).toEqual([true]);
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

  it('reports a disconnect only for the current connection', async () => {
    const { voice, statuses } = makeClient();
    const { callbacks } = await connected(voice);
    callbacks.onDisconnected();
    expect(statuses.at(-1)?.[0]).toBe('off');
    statuses.length = 0;
    await voice.disconnect();
    callbacks.onDisconnected();
    expect(statuses).toEqual([]);
  });

  it('disconnects quietly, even when the client fails to', async () => {
    const { voice, player } = makeClient();
    const { client, callbacks } = await connected(voice);
    callbacks.onTrackStarted({ kind: 'audio' });
    client.disconnectError = new Error('already closed');
    await voice.disconnect();
    expect(client.disconnected).toBe(true);
    expect(player.srcObject).toBeNull();
    voice.setMuted(true); // no client any more: nothing to call
    expect(client.micEnabled).toEqual([]);
  });

  it('shows errors from the voice process', async () => {
    const { voice, statuses } = makeClient();
    const { callbacks } = await connected(voice);
    callbacks.onError({ data: { message: 'boom' } });
    expect(statuses.at(-1)).toEqual(['error', '{"message":"boom"}']);
  });

  it('reports a lost connection after 5 s and recovers when it is back', async () => {
    vi.useFakeTimers();
    try {
      const { voice, statuses } = makeClient();
      await connected(voice);
      const transport = pipecat.FakeTransport.made[0] as any;
      transport.pc = { connectionState: 'connected' };
      await vi.advanceTimersByTimeAsync(3000);
      transport.pc = { connectionState: 'disconnected' };
      await vi.advanceTimersByTimeAsync(4000);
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
});
