import { afterEach, describe, expect, it, vi } from 'vitest';
import { VoiceBridge, parseIncoming } from './voiceBridge';

class FakeSocket extends EventTarget {
  static made: FakeSocket[] = [];
  readyState = 0;
  sent: string[] = [];
  closed = false;
  constructor(
    public url: string,
    public init: { headers?: Record<string, string> },
  ) {
    super();
    FakeSocket.made.push(this);
  }
  send(data: string) {
    this.sent.push(data);
  }
  close() {
    this.closed = true;
    this.readyState = 3;
    this.dispatchEvent(new Event('close'));
  }
  open() {
    this.readyState = 1;
    this.dispatchEvent(new Event('open'));
  }
  receive(message: unknown) {
    const event = new Event('message') as Event & { data: unknown };
    event.data =
      typeof message === 'string' ? message : JSON.stringify(message);
    this.dispatchEvent(event);
  }
  drop() {
    this.readyState = 3;
    this.dispatchEvent(new Event('close'));
  }
}

function makeBridge() {
  FakeSocket.made = [];
  return new VoiceBridge(FakeSocket as unknown as typeof WebSocket);
}

afterEach(() => vi.useRealTimers());

describe('parseIncoming', () => {
  it('accepts the three message kinds and nothing else', () => {
    expect(parseIncoming('{"type":"hello","epoch":2}')).toEqual({
      type: 'hello',
      epoch: 2,
    });
    expect(parseIncoming('{"type":"user-speaking","epoch":3}')).toEqual({
      type: 'user-speaking',
      epoch: 3,
      interrupted: false,
    });
    expect(
      parseIncoming('{"type":"user-speaking","epoch":3,"interrupted":true}'),
    ).toEqual({ type: 'user-speaking', epoch: 3, interrupted: true });
    expect(
      parseIncoming('{"type":"transcript","text":" hi ","epoch":3}'),
    ).toEqual({
      type: 'transcript',
      text: 'hi',
      epoch: 3,
    });
    for (const bad of [
      'nope',
      'null',
      '[]',
      '{"type":"transcript","text":"  ","epoch":3}',
      '{"type":"transcript","text":"hi","epoch":"3"}',
      '{"type":"transcript","text":"hi","epoch":1.5}',
      '{"type":"say","text":"hi","epoch":1}',
    ])
      expect(parseIncoming(bad)).toBeUndefined();
    expect(parseIncoming(new ArrayBuffer(2))).toBeUndefined();
  });
});

describe('VoiceBridge', () => {
  it('connects to /ws with the secret in a header, not the URL', () => {
    const bridge = makeBridge();
    bridge.connect('http://127.0.0.1:4321', 'a'.repeat(64));
    const [socket] = FakeSocket.made;
    expect(socket.url).toBe('ws://127.0.0.1:4321/ws');
    expect(socket.init.headers).toEqual({
      Authorization: `Bearer ${'a'.repeat(64)}`,
    });
    bridge.connect('http://127.0.0.1:4321', 'a'.repeat(64));
    expect(FakeSocket.made).toHaveLength(1); // same target: no reconnect
  });

  it('reports turns and tracks the latest epoch', () => {
    const bridge = makeBridge();
    const seen: unknown[] = [];
    bridge.on('user-speaking', (epoch, interrupted) =>
      seen.push(['speaking', epoch, interrupted]),
    );
    bridge.on('transcript', (text, epoch) => seen.push([text, epoch]));
    bridge.connect('http://127.0.0.1:1', 's');
    const [socket] = FakeSocket.made;
    socket.open();
    socket.receive({ type: 'hello', epoch: 4 });
    expect(bridge.latestEpoch).toBe(4);
    socket.receive({ type: 'user-speaking', epoch: 5, interrupted: true });
    socket.receive({ type: 'transcript', text: 'status?', epoch: 5 });
    socket.receive('garbage');
    expect(seen).toEqual([
      ['speaking', 5, true],
      ['status?', 5],
    ]);
    expect(bridge.latestEpoch).toBe(5);
  });

  it('sends sentences only while connected', () => {
    const bridge = makeBridge();
    bridge.say('Lost.', 1);
    bridge.connect('http://127.0.0.1:1', 's');
    const [socket] = FakeSocket.made;
    bridge.say('Too early.', 1);
    socket.open();
    bridge.say('On it.', 2);
    bridge.say('   ', 2);
    expect(socket.sent.map((s) => JSON.parse(s))).toEqual([
      { type: 'say', text: 'On it.', epoch: 2 },
    ]);
  });

  it('reconnects after the connection drops, until disconnected', () => {
    vi.useFakeTimers();
    const bridge = makeBridge();
    bridge.connect('http://127.0.0.1:1', 's');
    FakeSocket.made[0].drop();
    vi.advanceTimersByTime(500);
    expect(FakeSocket.made).toHaveLength(2);
    bridge.disconnect();
    expect(FakeSocket.made[1].closed).toBe(true);
    vi.advanceTimersByTime(5000);
    expect(FakeSocket.made).toHaveLength(2);
  });

  it('moves to a new address after a restart', () => {
    const bridge = makeBridge();
    bridge.connect('http://127.0.0.1:1', 's');
    bridge.connect('http://127.0.0.1:2', 't');
    expect(FakeSocket.made).toHaveLength(2);
    expect(FakeSocket.made[0].closed).toBe(true);
    expect(FakeSocket.made[1].url).toBe('ws://127.0.0.1:2/ws');
  });
});
