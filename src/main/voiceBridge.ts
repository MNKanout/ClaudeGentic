// The control channel to the voice process: a WebSocket to its /ws route on
// 127.0.0.1, authenticated with the per-launch secret in a header. Electron
// main is the client, so it reconnects on its own after the voice process
// restarts. Messages are JSON:
//   from Python: {type: 'hello', epoch} when the channel opens
//                {type: 'user-speaking', epoch, interrupted} when the user
//                  starts talking (interrupted: over the app's speech)
//                {type: 'transcript', text, epoch, overlap} when their turn
//                  ends (overlap: the turn began while the app was speaking
//                  or just after, so it may be the app's own voice)
//   to Python:   {type: 'say', text, epoch, prompt?} one sentence of a reply
//                  to speak (prompt: an approval prompt)
// The epoch counts the user's turns. A reply is tagged with the epoch of the
// turn it answers, and Python only speaks text tagged with the current one,
// so once the user starts talking again, the rest of an older reply is
// never spoken.
import { EventEmitter } from 'node:events';

const RETRY_MS = 500;
// Longer text is cut: the voice process speaks at most this much at once, and
// a spoken turn is never this long.
export const MAX_TEXT = 2000;

type Incoming =
  | { type: 'hello'; epoch: number }
  | { type: 'user-speaking'; epoch: number; interrupted: boolean }
  | { type: 'transcript'; text: string; epoch: number; overlap: boolean };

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
  if (type === 'hello') return { type, epoch };
  if (type === 'user-speaking')
    return { type, epoch, interrupted: interrupted === true };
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

  // Close the current socket ourselves. Its own close event is ignored once
  // it is no longer current, so say here that the channel went away.
  private drop(): void {
    const ws = this.ws;
    if (!ws) return;
    const wasOpen = ws.readyState === 1; // OPEN
    this.ws = undefined;
    ws.close();
    if (wasOpen) this.emit('disconnected');
  }

  get connected(): boolean {
    return this.ws?.readyState === 1; // OPEN
  }

  // Speak one sentence of the reply to the user's turn `epoch`. False if it
  // could not be sent.
  say(text: string, epoch: number, prompt = false): boolean {
    if (!this.connected || !text.trim()) return false;
    this.ws!.send(
      JSON.stringify({
        type: 'say',
        text: text.slice(0, MAX_TEXT),
        epoch,
        ...(prompt ? { prompt: true } : {}),
      }),
    );
    return true;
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
    ws.addEventListener('open', () => this.emit('connected'));
    ws.addEventListener('message', (event) => {
      const message = parseIncoming(event.data);
      if (!message) return;
      this.latestEpoch = message.epoch;
      if (message.type === 'user-speaking')
        this.emit('user-speaking', message.epoch, message.interrupted);
      else if (message.type === 'transcript')
        this.emit('transcript', message.text, message.epoch, message.overlap);
    });
    ws.addEventListener('close', () => {
      if (this.ws !== ws) return;
      this.ws = undefined;
      this.emit('disconnected');
      if (this.target === target)
        this.retry = setTimeout(() => this.open(), RETRY_MS);
    });
  }
}
