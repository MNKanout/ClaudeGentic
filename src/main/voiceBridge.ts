// The control channel to the voice process: a WebSocket to its /ws route on
// 127.0.0.1, authenticated with the per-launch secret in a header. Electron
// main is the client, so it reconnects on its own after the voice process
// restarts. Messages are JSON:
//   from Python: {type: 'hello', epoch, session} when the channel opens
//                {type: 'session', up, epoch} when a voice (WebRTC) session
//                  starts or ends: without one nothing sent is spoken
//                {type: 'user-speaking', epoch, interrupted, playing?} when
//                  the user starts talking (interrupted: over the app's
//                  speech; playing: the id of the line they talked over)
//                {type: 'transcript', text, epoch, overlap} when their turn
//                  ends (overlap: the turn began while the app was speaking
//                  or just after, so it may be the app's own voice)
//                {type: 'spoken', id, epoch} a line sent with an id was
//                  handed to speech (only now can the user hear it)
//   to Python:   {type: 'say', text, epoch, prompt?, announce?, id?} one
//                  sentence to speak. prompt: an approval prompt; announce:
//                  an announcement. Neither answers a turn, so the voice
//                  process holds them while the user is talking instead of
//                  dropping them for their epoch.
//                {type: 'unsay', ids} drop the held lines with exactly these
//                  ids (their requests no longer wait); a line already
//                  handed to speech still plays.
// When the channel goes, the voice process drops the prompts it still holds
// (main forgets them too: see Commands.voiceLost), so an unsay that could
// not be sent then is not needed.
// The epoch counts the user's turns. A reply is tagged with the epoch of the
// turn it answers, and Python only speaks text tagged with the current one,
// so once the user starts talking again, the rest of an older reply is
// never spoken.
import { EventEmitter } from 'node:events';

const RETRY_MS = 500;
// Longer text is cut: the voice process speaks at most this much at once, and
// a spoken turn is never this long.
export const MAX_TEXT = 2000;
const MAX_ID = 64;
// The most ids one unsay names (the voice process takes no more).
export const MAX_UNSAY = 100;

// How to speak a line: as an approval prompt or an announcement (held while
// the user talks), and with an id to have its hand-off to speech reported.
export type SayOptions = { prompt?: boolean; announce?: boolean; id?: string };

type Incoming =
  | { type: 'hello'; epoch: number; session: boolean; id?: number }
  | { type: 'session'; epoch: number; up: boolean; id?: number }
  | {
      type: 'user-speaking';
      epoch: number;
      interrupted: boolean;
      playing?: string;
    }
  | { type: 'transcript'; text: string; epoch: number; overlap: boolean }
  | { type: 'spoken'; id: string; epoch: number };

export function parseIncoming(data: unknown): Incoming | undefined {
  if (typeof data !== 'string') return undefined;
  let message: Record<string, unknown>;
  try {
    message = JSON.parse(data);
  } catch {
    return undefined;
  }
  if (!message || typeof message !== 'object') return undefined;
  const { type, epoch, text, interrupted } = message;
  if (typeof epoch !== 'number' || !Number.isInteger(epoch)) return undefined;
  // Whether a voice session is attached; missing counts as none. The id
  // says which session, so a new one taking over is noticed.
  const id = (value: unknown) =>
    typeof value === 'number' && Number.isInteger(value) ? { id: value } : {};
  if (type === 'hello')
    return {
      type,
      epoch,
      session: message.session === true,
      ...id(message.sessionId),
    };
  if (type === 'session')
    return { type, epoch, up: message.up === true, ...id(message.id) };
  if (type === 'user-speaking') {
    const { playing } = message;
    return {
      type,
      epoch,
      interrupted: interrupted === true,
      ...(typeof playing === 'string' && playing && playing.length <= MAX_ID
        ? { playing }
        : {}),
    };
  }
  if (
    type === 'spoken' &&
    typeof message.id === 'string' &&
    message.id &&
    message.id.length <= MAX_ID
  )
    return { type, id: message.id, epoch };
  // A missing overlap flag counts as overlap: the safe side.
  if (type === 'transcript' && typeof text === 'string' && text.trim())
    return {
      type,
      text: text.trim().slice(0, MAX_TEXT),
      epoch,
      overlap: message.overlap !== false,
    };
  return undefined;
}

export class VoiceBridge extends EventEmitter {
  private ws?: WebSocket;
  private target?: { url: string; secret: string };
  private retry?: ReturnType<typeof setTimeout>;
  // The epoch of the user's latest turn, as last reported by Python.
  latestEpoch = 0;
  // A voice (WebRTC) session is attached, as the voice process last said,
  // and which one.
  private sessionUp = false;
  private sessionId?: number;

  constructor(private WebSocketImpl: typeof WebSocket = WebSocket) {
    super();
  }

  // Connect to the voice process at this address (again, if it changed).
  connect(url: string, secret: string): void {
    const wsUrl = url.replace(/^http/, 'ws') + '/ws';
    if (this.target?.url === wsUrl && this.target.secret === secret) return;
    this.target = { url: wsUrl, secret };
    this.open();
  }

  disconnect(): void {
    this.target = undefined;
    clearTimeout(this.retry);
    this.drop();
  }

  // Lines sent while no session was attached were never spoken. A new
  // session taking over from one still up counts as the old one lost (its
  // held and unplayed lines are gone) and a new one up.
  private setSession(up: boolean, id?: number): void {
    const replaced =
      this.sessionUp &&
      up &&
      id !== undefined &&
      this.sessionId !== undefined &&
      id !== this.sessionId;
    const lost = (this.sessionUp && !up) || replaced;
    const back = (!this.sessionUp && up) || replaced;
    this.sessionUp = up;
    this.sessionId = up ? id : undefined;
    if (lost) this.emit('session-lost');
    if (back) this.emit('session-up');
  }

  // Close the current socket ourselves. Its own close event is ignored once
  // it is no longer current, so say here that the channel went away.
  private drop(): void {
    const ws = this.ws;
    if (!ws) return;
    const wasOpen = ws.readyState === 1; // OPEN
    this.ws = undefined;
    this.sessionUp = false;
    ws.close();
    if (wasOpen) this.emit('disconnected');
  }

  get connected(): boolean {
    return this.ws?.readyState === 1; // OPEN
  }

  // True when what say() sends can be spoken now: the channel is open, the
  // voice process said hello on it, and a voice session is attached.
  get canSpeak(): boolean {
    return this.connected && this.sessionUp;
  }

  // Off while the user dictates: the voice process only listens, and
  // nothing is spoken (a prompt that isn't spoken isn't counted as heard).
  speaking = true;

  setSpeaking(on: boolean): void {
    this.speaking = on;
  }

  // Speak one sentence of the reply to the user's turn `epoch`. False if it
  // can't be spoken (not connected, no voice session attached, or the user
  // is dictating).
  say(text: string, epoch: number, options: SayOptions = {}): boolean {
    if (!this.speaking || !this.connected || !text.trim()) return false;
    const spoken = this.sessionUp;
    const { prompt, announce, id } = options;
    this.ws!.send(
      JSON.stringify({
        type: 'say',
        text: text.slice(0, MAX_TEXT),
        epoch,
        ...(prompt ? { prompt: true } : {}),
        ...(announce ? { announce: true } : {}),
        ...(id ? { id: id.slice(0, MAX_ID) } : {}),
      }),
    );
    return spoken;
  }

  // Take back lines sent with these ids that the voice process still holds
  // (the user was talking, or it was saying something else): their requests
  // no longer wait, so they must not be said late. Ids are cut as say() cut
  // them. Sent while dictating too: lines held from before still wait. Not
  // sent while the channel is down: the voice process dropped its held
  // prompts when it went.
  unsay(ids: string[]): void {
    if (!this.connected) return;
    const valid = ids
      .filter((id) => typeof id === 'string' && id.length > 0)
      .map((id) => id.slice(0, MAX_ID))
      .slice(0, MAX_UNSAY);
    if (!valid.length) return;
    this.ws!.send(JSON.stringify({ type: 'unsay', ids: valid }));
  }

  private open(): void {
    clearTimeout(this.retry);
    this.drop();
    const target = this.target;
    if (!target) return;
    // Node's WebSocket (undici) accepts headers; browsers cannot set them.
    const ws = new this.WebSocketImpl(target.url, {
      headers: { Authorization: `Bearer ${target.secret}` },
    } as unknown as string[]);
    this.ws = ws;
    // Nothing can be spoken on a new socket until its hello says so.
    this.setSession(false);
    ws.addEventListener('open', () => this.emit('connected'));
    ws.addEventListener('message', (event) => {
      const message = parseIncoming(event.data);
      if (!message) return;
      this.latestEpoch = message.epoch;
      if (message.type === 'hello')
        this.setSession(message.session, message.id);
      else if (message.type === 'session')
        this.setSession(message.up, message.id);
      if (message.type === 'user-speaking')
        this.emit(
          'user-speaking',
          message.epoch,
          message.interrupted,
          message.playing,
        );
      else if (message.type === 'transcript')
        this.emit('transcript', message.text, message.epoch, message.overlap);
      else if (message.type === 'spoken')
        this.emit('spoken', message.id, message.epoch);
    });
    ws.addEventListener('close', () => {
      if (this.ws !== ws) return;
      this.ws = undefined;
      this.sessionUp = false;
      this.emit('disconnected');
      if (this.target === target)
        this.retry = setTimeout(() => this.open(), RETRY_MS);
    });
  }
}
