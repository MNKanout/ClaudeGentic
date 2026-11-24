// Connects the window to the local voice process with Pipecat's official JS
// client over WebRTC: the microphone goes out, the app's speech comes back and
// plays through an <audio> element (the path Chromium's echo canceller uses
// as its reference).
import { PipecatClient } from '@pipecat-ai/client-js';
import { SmallWebRTCTransport } from '@pipecat-ai/small-webrtc-transport';
import type { VoiceConnectInfo } from '../shared/types';
import { LocalMediaManager } from './localMedia';

type TransportOptions = NonNullable<
  ConstructorParameters<typeof SmallWebRTCTransport>[0]
>;

export type MicStatus =
  | 'off'
  | 'connecting'
  | 'listening'
  | 'hearing-you'
  | 'speaking'
  | 'error';

export type VoiceClientEvents = {
  onStatus(status: MicStatus, detail?: string): void;
};

// How long the WebRTC connection may be down before the dashboard says so.
// (The transport keeps retrying on its own meanwhile.) ICE itself takes about
// 7 s to notice a silent peer.
const LOST_AFTER_S = 3;
// After the connection is gone for good (or could not be made), start over.
const RECONNECT_MS = 2000;

export class VoiceClient {
  private client?: PipecatClient;
  private player = new Audio();
  private trace?: VoiceTrace;
  private watchdog?: ReturnType<typeof setInterval>;
  private retry?: ReturnType<typeof setTimeout>;
  private info?: VoiceConnectInfo;
  // Bumped by every connect() and disconnect(), so an older call that is
  // still closing the previous client knows it has been superseded.
  private generation = 0;
  private muted = false;
  // The microphone's live volume, for the recording waveform.
  private meter = new LevelMeter();

  constructor(
    private events: VoiceClientEvents,
    testMode = false,
  ) {
    this.player.autoplay = true;
    if (testMode) this.trace = new VoiceTrace();
  }

  // Connect, and keep reconnecting to this address until disconnect().
  async connect(info: VoiceConnectInfo): Promise<void> {
    const generation = ++this.generation;
    this.info = info;
    await this.teardown();
    if (generation !== this.generation) return;
    const media = new LocalMediaManager();
    const transport = new SmallWebRTCTransport({
      iceServers: [], // local only: no STUN or TURN servers
      // The transport is typed against a media manager class it does not
      // export; ours implements the same calls.
      mediaManager: media as unknown as TransportOptions['mediaManager'],
    });
    const client = new PipecatClient({
      transport,
      enableMic: !this.muted,
      enableCam: false,
      callbacks: {
        onTrackStarted: (track) => {
          if (track.kind !== 'audio' || track === media.tracks().local.audio)
            return;
          this.player.srcObject = new MediaStream([track]);
          this.trace?.watchBot(track);
        },
        // The voice process interrupts its speech whenever it hears the
        // user, but audio already on its way here (jitter buffer, network)
        // would keep playing for a few hundred ms. Silence it at once; the
        // next reply unmutes.
        onUserStartedSpeaking: () => {
          this.player.muted = true;
          this.trace?.event('player-muted');
          this.trace?.event('user-started');
          this.events.onStatus('hearing-you');
        },
        onUserStoppedSpeaking: () => this.events.onStatus('listening'),
        onBotStartedSpeaking: () => {
          this.player.muted = false;
          this.trace?.event('bot-started');
          this.events.onStatus('speaking');
        },
        onBotStoppedSpeaking: () => {
          this.trace?.event('bot-stopped');
          this.events.onStatus('listening');
        },
        // Not ours: the voice process ended the session (or the transport
        // gave up retrying). Start a fresh one.
        onDisconnected: () => {
          if (this.client !== client) return;
          this.events.onStatus('connecting', 'Reconnecting…');
          this.reconnectSoon();
        },
        onError: (message) => {
          const data = message.data as { error?: unknown; message?: unknown };
          const text = data?.error ?? data?.message ?? JSON.stringify(data);
          this.events.onStatus('error', String(text));
        },
      },
    });
    this.client = client;
    this.trace?.watchTransport(transport);
    this.events.onStatus('connecting');
    try {
      await client.connect({
        webrtcRequestParams: {
          endpoint: `${info.url}/api/offer`,
          headers: new Headers({ Authorization: `Bearer ${info.secret}` }),
          timeout: 10_000,
        },
      });
    } catch (err) {
      if (this.client === client) {
        this.events.onStatus(
          'error',
          err instanceof Error ? err.message : String(err),
        );
        this.reconnectSoon();
      }
      return;
    }
    if (this.client !== client) return; // replaced while connecting
    const mic = media.tracks().local.audio;
    if (mic) {
      this.trace?.watchMic(mic);
      this.meter.watch(mic);
    }
    this.events.onStatus('listening');
    this.watchConnection(client, transport);
  }

  // A voice process that hangs keeps the window's state "ready", so check the
  // peer connection itself once a second.
  private watchConnection(
    client: PipecatClient,
    transport: SmallWebRTCTransport,
  ): void {
    clearInterval(this.watchdog);
    let downFor = 0;
    this.watchdog = setInterval(() => {
      if (this.client !== client) return;
      const pc = (transport as unknown as { pc?: RTCPeerConnection }).pc;
      if (pc?.connectionState === 'connected') {
        if (downFor >= LOST_AFTER_S) this.events.onStatus('listening');
        downFor = 0;
      } else if (++downFor === LOST_AFTER_S) {
        this.events.onStatus(
          'error',
          'Lost the connection to the voice process. Retrying…',
        );
      }
    }, 1000);
  }

  setMuted(muted: boolean): void {
    this.muted = muted;
    this.client?.enableMic(!muted);
  }

  isMuted(): boolean {
    return this.muted;
  }

  // How loud the microphone is right now (RMS, 0 to 1); 0 when muted or
  // not connected.
  micLevel(): number {
    return this.muted ? 0 : this.meter.level();
  }

  // Stop for good (until the next connect()).
  async disconnect(): Promise<void> {
    this.generation++;
    this.info = undefined;
    await this.teardown();
  }

  private reconnectSoon(): void {
    const info = this.info;
    clearTimeout(this.retry);
    clearInterval(this.watchdog);
    if (!info) return;
    this.retry = setTimeout(() => {
      if (this.info === info) void this.connect(info);
    }, RECONNECT_MS);
  }

  private async teardown(): Promise<void> {
    clearTimeout(this.retry);
    clearInterval(this.watchdog);
    const client = this.client;
    this.client = undefined;
    this.player.srcObject = null;
    this.meter.stop();
    if (client) await client.disconnect().catch(() => {});
  }
}

// Measures one track's volume on demand. The audio is only analysed in the
// window, never recorded or sent anywhere.
class LevelMeter {
  private context?: AudioContext;
  private source?: MediaStreamAudioSourceNode;
  private node?: AnalyserNode;

  // Only for the waveform: if the audio can't be analysed, the voice
  // connection carries on without it (the wave stays flat).
  watch(track: MediaStreamTrack): void {
    this.stop();
    try {
      this.context ??= new AudioContext();
      void this.context.resume();
      const node = this.context.createAnalyser();
      node.fftSize = 512;
      this.source = this.context.createMediaStreamSource(
        new MediaStream([track]),
      );
      this.source.connect(node);
      this.node = node;
    } catch {
      this.stop();
    }
  }

  level(): number {
    return rms(this.node);
  }

  stop(): void {
    this.source?.disconnect();
    this.source = undefined;
    this.node = undefined;
  }
}

// Test mode only: samples the microphone and the app's speech every 10 ms on
// one clock, so an automated test can measure how fast speech stops when the
// user talks over it. Read over CDP as window.voiceTrace.
class VoiceTrace {
  private context = new AudioContext();
  private mic?: AnalyserNode;
  private bot?: AnalyserNode;
  private data = {
    samples: [] as [number, number, number][],
    events: [] as [number, string][],
  };

  constructor() {
    (window as unknown as { voiceTrace: unknown }).voiceTrace = this.data;
    setInterval(() => this.sample(), 10);
  }

  watchMic(track: MediaStreamTrack): void {
    this.mic = this.analyser(track);
  }

  watchBot(track: MediaStreamTrack): void {
    this.bot = this.analyser(track);
  }

  // Lets a test read WebRTC stats (for example the jitter buffer delay).
  watchTransport(transport: unknown): void {
    (window as unknown as { voiceTransport: unknown }).voiceTransport =
      transport;
  }

  event(name: string): void {
    this.data.events.push([performance.now(), name]);
  }

  private analyser(track: MediaStreamTrack): AnalyserNode {
    void this.context.resume();
    const node = this.context.createAnalyser();
    node.fftSize = 512;
    this.context
      .createMediaStreamSource(new MediaStream([track]))
      .connect(node);
    return node;
  }

  private sample(): void {
    if (!this.mic && !this.bot) return;
    this.data.samples.push([performance.now(), rms(this.mic), rms(this.bot)]);
  }
}

function rms(node?: AnalyserNode): number {
  if (!node) return 0;
  const buffer = new Float32Array(node.fftSize);
  node.getFloatTimeDomainData(buffer);
  let sum = 0;
  for (const value of buffer) sum += value * value;
  return Math.round(Math.sqrt(sum / buffer.length) * 10000) / 10000;
}
