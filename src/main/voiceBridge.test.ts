import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  MAX_TEXT,
  MAX_UNSAY,
  type SayOptions,
  VoiceBridge,
  parseIncoming,
} from './voiceBridge';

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
    this.receiveRaw(
      typeof message === 'string' ? message : JSON.stringify(message),
    );
  }
  receiveRaw(data: unknown) {
    const event = new Event('message') as Event & { data: unknown };
    event.data = data;
    this.dispatchEvent(event);
  }
  drop() {
    this.readyState = 3;
    this.dispatchEvent(new Event('close'));
  }
}

// Like a real WebSocket, close() only starts closing; the close event
// arrives later (finishClose).
class SlowClosingSocket extends FakeSocket {
  close() {
    this.closed = true;
    this.readyState = 2; // CLOSING
  }
  finishClose() {
    this.readyState = 3;
    this.dispatchEvent(new Event('close'));
  }
}

function makeBridge(Impl: typeof FakeSocket = FakeSocket) {
  FakeSocket.made = [];
  return new VoiceBridge(Impl as unknown as typeof WebSocket);
}

function watch(bridge: VoiceBridge) {
  const events: string[] = [];
  for (const name of [
    'connected',
    'disconnected',
    'user-speaking',
    'transcript',
  ])
    bridge.on(name, () => events.push(name));
  return events;
}

afterEach(() => vi.useRealTimers());

describe('parseIncoming', () => {
  it('accepts the three message kinds and nothing else', () => {
    expect(parseIncoming('{"type":"hello","epoch":2}')).toEqual({
      type: 'hello',
      epoch: 2,
      session: false,
    });
    expect(parseIncoming('{"type":"user-speaking","epoch":3}')).toEqual({
      type: 'user-speaking',
      epoch: 3,
      interrupted: false,
    });
    expect(
      parseIncoming('{"type":"user-speaking","epoch":3,"interrupted":true}'),
    ).toEqual({ type: 'user-speaking', epoch: 3, interrupted: true });
    // The line talked over, when it had an id; anything else is left out.
    expect(
      parseIncoming(
        '{"type":"user-speaking","epoch":3,"interrupted":true,"playing":"report-2-1"}',
      ),
    ).toEqual({
      type: 'user-speaking',
      epoch: 3,
      interrupted: true,
      playing: 'report-2-1',
    });
    for (const playing of ['""', '7', `"${'x'.repeat(65)}"`])
      expect(
        parseIncoming(
          `{"type":"user-speaking","epoch":3,"interrupted":true,"playing":${playing}}`,
        ),
      ).toEqual({ type: 'user-speaking', epoch: 3, interrupted: true });
    expect(
      parseIncoming('{"type":"transcript","text":" hi ","epoch":3}'),
    ).toEqual({
      type: 'transcript',
      text: 'hi',
      epoch: 3,
      // No flag: counted as overlap, the safe side.
      overlap: true,
    });
    expect(
      parseIncoming(
        '{"type":"transcript","text":"yes","epoch":4,"overlap":false}',
      ),
    ).toEqual({ type: 'transcript', text: 'yes', epoch: 4, overlap: false });
    expect(
      parseIncoming(
        '{"type":"transcript","text":"yes","epoch":4,"overlap":"false"}',
      ),
    ).toMatchObject({ overlap: true });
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
    socket.receive({ type: 'hello', epoch: 4, session: true });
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

  it('says nothing while the user dictates, and reports it as not spoken', () => {
    const bridge = makeBridge();
    bridge.connect('http://127.0.0.1:1', 's');
    const [socket] = FakeSocket.made;
    socket.open();
    bridge.setSpeaking(false);
    expect(bridge.say('Billing wants to run npm.', 1, { prompt: true })).toBe(
      false,
    );
    expect(socket.sent).toEqual([]);
    bridge.setSpeaking(true);
    bridge.say('On it.', 2);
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

describe('VoiceBridge, more cases', () => {
  it('ignores malformed messages, leaving the epoch alone', () => {
    const bridge = makeBridge();
    const events = watch(bridge);
    bridge.connect('http://127.0.0.1:1', 's');
    const [socket] = FakeSocket.made;
    socket.open();
    socket.receive({ type: 'hello', epoch: 2, session: true });
    for (const bad of [
      'garbage',
      '5',
      'null',
      '{"type":"user-speaking"}',
      '{"type":"transcript","text":"hi","epoch":"9"}',
      '{"type":"transcript","epoch":9}',
      '{"type":"say","text":"hi","epoch":9}',
      '{"type":"hello","epoch":9.5}',
    ])
      socket.receive(bad);
    socket.receiveRaw(new ArrayBuffer(4));
    socket.receiveRaw(new Blob(['{"type":"hello","epoch":9}']));
    expect(bridge.latestEpoch).toBe(2);
    expect(events).toEqual(['connected']);
  });

  it('takes the epoch from hello, also when a restarted process counts from 0', () => {
    const bridge = makeBridge();
    const events = watch(bridge);
    bridge.connect('http://127.0.0.1:1', 's');
    FakeSocket.made[0].open();
    FakeSocket.made[0].receive({ type: 'hello', epoch: 6, session: true });
    expect(bridge.latestEpoch).toBe(6);
    bridge.connect('http://127.0.0.1:2', 't');
    FakeSocket.made[1].open();
    FakeSocket.made[1].receive({ type: 'hello', epoch: 0, session: true });
    expect(bridge.latestEpoch).toBe(0);
    expect(events.filter((e) => e !== 'disconnected')).toEqual([
      'connected',
      'connected',
    ]);
  });

  it('waits 500 ms to reconnect, and keeps trying while refused', () => {
    vi.useFakeTimers();
    const bridge = makeBridge();
    const events = watch(bridge);
    bridge.connect('http://127.0.0.1:1', 's');
    FakeSocket.made[0].open();
    FakeSocket.made[0].drop();
    expect(bridge.connected).toBe(false);
    vi.advanceTimersByTime(499);
    expect(FakeSocket.made).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(FakeSocket.made).toHaveLength(2);
    FakeSocket.made[1].drop(); // refused: closes without opening
    vi.advanceTimersByTime(500);
    expect(FakeSocket.made).toHaveLength(3);
    const last = FakeSocket.made[2];
    expect(last.url).toBe('ws://127.0.0.1:1/ws');
    expect(last.init.headers).toEqual({ Authorization: 'Bearer s' });
    last.open();
    expect(bridge.connected).toBe(true);
    expect(events).toEqual([
      'connected',
      'disconnected',
      'disconnected',
      'connected',
    ]);
  });

  it('makes one socket when a new address comes while a retry is pending', () => {
    vi.useFakeTimers();
    const bridge = makeBridge();
    bridge.connect('http://127.0.0.1:1', 's');
    FakeSocket.made[0].drop();
    bridge.connect('http://127.0.0.1:2', 't');
    vi.advanceTimersByTime(2000);
    expect(FakeSocket.made.map((s) => s.url)).toEqual([
      'ws://127.0.0.1:1/ws',
      'ws://127.0.0.1:2/ws',
    ]);
  });

  it('ignores the late close of a socket replaced while still connecting', () => {
    vi.useFakeTimers();
    const bridge = makeBridge(SlowClosingSocket);
    const events = watch(bridge);
    bridge.connect('http://127.0.0.1:1', 's');
    bridge.connect('http://127.0.0.1:2', 't');
    const [old, current] = FakeSocket.made as SlowClosingSocket[];
    expect(old.closed).toBe(true);
    old.finishClose();
    vi.advanceTimersByTime(2000);
    expect(FakeSocket.made).toHaveLength(2);
    expect(events).toEqual([]);
    current.open();
    bridge.say('On it.', 1);
    expect(current.sent).toHaveLength(1);
    expect(old.sent).toHaveLength(0);
  });

  it('stops for good when disconnected while connecting', () => {
    vi.useFakeTimers();
    const bridge = makeBridge(SlowClosingSocket);
    const events = watch(bridge);
    bridge.connect('http://127.0.0.1:1', 's');
    bridge.disconnect();
    (FakeSocket.made[0] as SlowClosingSocket).finishClose();
    vi.advanceTimersByTime(2000);
    expect(FakeSocket.made).toHaveLength(1);
    expect(events).toEqual([]);
    expect(bridge.connected).toBe(false);
    bridge.say('Lost.', 0);
    expect(FakeSocket.made[0].sent).toEqual([]);
  });

  it('opens again after a disconnect, even to the same address', () => {
    const bridge = makeBridge();
    bridge.connect('http://127.0.0.1:1', 's');
    bridge.disconnect();
    bridge.connect('http://127.0.0.1:1', 's');
    expect(FakeSocket.made).toHaveLength(2);
    expect(FakeSocket.made[1].closed).toBe(false);
  });

  it('reconnects when the same port comes back with a new secret', () => {
    const bridge = makeBridge();
    bridge.connect('http://127.0.0.1:1', 's');
    bridge.connect('http://127.0.0.1:1', 'new-secret');
    expect(FakeSocket.made).toHaveLength(2);
    expect(FakeSocket.made[1].init.headers).toEqual({
      Authorization: 'Bearer new-secret',
    });
  });
});

describe('VoiceBridge text caps', () => {
  it('cuts a long transcript to MAX_TEXT after trimming it', () => {
    const long = '  ' + 'a'.repeat(MAX_TEXT + 500) + '  ';
    const message = parseIncoming(
      JSON.stringify({ type: 'transcript', text: long, epoch: 1 }),
    );
    expect(message).toEqual({
      type: 'transcript',
      overlap: true,
      text: 'a'.repeat(MAX_TEXT),
      epoch: 1,
    });
  });

  it('keeps a transcript of exactly MAX_TEXT whole', () => {
    const text = 'b'.repeat(MAX_TEXT);
    expect(
      parseIncoming(JSON.stringify({ type: 'transcript', text, epoch: 2 })),
    ).toMatchObject({ text });
  });

  it('cuts a long sentence to MAX_TEXT before sending it', () => {
    const bridge = makeBridge();
    bridge.connect('http://127.0.0.1:1', 's');
    const [socket] = FakeSocket.made;
    socket.open();
    bridge.say('c'.repeat(MAX_TEXT * 3), 5);
    bridge.say('d'.repeat(MAX_TEXT), 5);
    const sent = socket.sent.map((s) => JSON.parse(s));
    expect(sent[0]).toEqual({
      type: 'say',
      text: 'c'.repeat(MAX_TEXT),
      epoch: 5,
    });
    expect(sent[1].text).toHaveLength(MAX_TEXT);
  });

  it('matches the voice process limit on spoken text', () => {
    // voice/electron_bridge.py: MAX_SAY_CHARS = 2000
    expect(MAX_TEXT).toBe(2000);
  });

  it('accepts the clock-based epochs a voice process starts from', () => {
    const epoch = Date.now();
    const bridge = makeBridge();
    bridge.connect('http://127.0.0.1:1', 's');
    const [socket] = FakeSocket.made;
    socket.open();
    socket.receive({ type: 'hello', epoch });
    expect(bridge.latestEpoch).toBe(epoch);
    socket.receive({
      type: 'user-speaking',
      epoch: epoch + 1,
      interrupted: true,
    });
    expect(bridge.latestEpoch).toBe(epoch + 1);
    bridge.say('Okay.', epoch + 1);
    expect(JSON.parse(socket.sent[0]).epoch).toBe(epoch + 1);
  });
});

// --- Test-engineer review (Phase 4) -----------------------------------------

describe('VoiceBridge, review: the overlap flag', () => {
  it('counts anything but a real false as overlap', () => {
    const overlap = (value: unknown) =>
      (
        parseIncoming(
          JSON.stringify({
            type: 'transcript',
            text: 'yes',
            epoch: 1,
            overlap: value,
          }),
        ) as { overlap: boolean }
      ).overlap;
    expect(overlap(false)).toBe(false);
    for (const value of [true, 0, null, '', 'no', [], {}]) {
      expect(overlap(value), JSON.stringify(value)).toBe(true);
    }
  });

  it('passes the flag on with the transcript', () => {
    const bridge = makeBridge();
    const seen: unknown[] = [];
    bridge.on('transcript', (...args) => seen.push(args));
    bridge.connect('http://127.0.0.1:1', 's');
    const [socket] = FakeSocket.made;
    socket.open();
    socket.receive({
      type: 'transcript',
      text: 'yes',
      epoch: 2,
      overlap: false,
    });
    socket.receive({
      type: 'transcript',
      text: 'yes',
      epoch: 3,
      overlap: true,
    });
    socket.receive({ type: 'transcript', text: 'yes', epoch: 4 });
    expect(seen).toEqual([
      ['yes', 2, false],
      ['yes', 3, true],
      ['yes', 4, true],
    ]);
  });

  it('says whether a sentence could be sent', () => {
    const bridge = makeBridge();
    expect(bridge.say('hello', 1)).toBe(false);
    bridge.connect('http://127.0.0.1:1', 's');
    const [socket] = FakeSocket.made;
    expect(bridge.say('hello', 1)).toBe(false); // still connecting
    socket.open();
    expect(bridge.say('  ', 1)).toBe(false);
    // Sent, but nothing speaks it until a voice session is attached.
    expect(bridge.say('hello', 1)).toBe(false);
    expect(socket.sent).toHaveLength(1);
    socket.receive({ type: 'hello', epoch: 1, session: true });
    expect(bridge.say('hello', 1)).toBe(true);
    socket.receive({ type: 'session', epoch: 1, up: false });
    expect(bridge.say('hello', 1)).toBe(false);
  });

  it('reports a voice session that ended, once', () => {
    const bridge = makeBridge();
    const lost: number[] = [];
    bridge.on('session-lost', () => lost.push(1));
    bridge.connect('http://127.0.0.1:1', 's');
    const [socket] = FakeSocket.made;
    socket.open();
    socket.receive({ type: 'hello', epoch: 1, session: false });
    socket.receive({ type: 'session', epoch: 1, up: true });
    socket.receive({ type: 'session', epoch: 1, up: false });
    socket.receive({ type: 'session', epoch: 1, up: false });
    expect(lost).toEqual([1]);
    expect(parseIncoming('{"type":"session","epoch":1,"up":"yes"}')).toEqual({
      type: 'session',
      epoch: 1,
      up: false,
    });
  });
});

describe('VoiceBridge, advisor: every lost channel is reported', () => {
  it('reports disconnect() at once, even before the socket finishes closing', () => {
    const bridge = makeBridge(SlowClosingSocket);
    const events = watch(bridge);
    bridge.connect('http://127.0.0.1:1', 's');
    const [socket] = FakeSocket.made as SlowClosingSocket[];
    socket.open();
    bridge.disconnect();
    expect(events).toEqual(['connected', 'disconnected']);
    socket.finishClose(); // late: not reported twice
    expect(events).toEqual(['connected', 'disconnected']);
    bridge.disconnect(); // nothing left to drop
    expect(events).toEqual(['connected', 'disconnected']);
  });

  it('reports the old channel when a new address replaces it', () => {
    const bridge = makeBridge(SlowClosingSocket);
    const events = watch(bridge);
    bridge.connect('http://127.0.0.1:1', 's');
    (FakeSocket.made[0] as SlowClosingSocket).open();
    bridge.connect('http://127.0.0.1:2', 's2');
    expect(events).toEqual(['connected', 'disconnected']);
    expect(FakeSocket.made).toHaveLength(2);
  });
});

// As main.ts speaks through the bridge, with the voice process's report: a
// line it speaks (connected, session attached) is reported spoken at once,
// as when the user is quiet.
function speakAndReport(
  bridge: VoiceBridge,
  commands: () => import('./commands').Commands,
) {
  return (text: string, options?: SayOptions) => {
    const ok = bridge.say(text, bridge.latestEpoch, options);
    if (ok && options?.id) commands().spoken(options.id, bridge.latestEpoch);
    return ok;
  };
}

// --- Test engineer, round 2 ---------------------------------------------------

describe('VoiceBridge, round 2: a lost channel and a bare yes', () => {
  // main.ts's wiring: Commands speak through the bridge, and a lost channel
  // stops a bare yes from answering the prompt it may have cut off.
  async function wired() {
    const { AgentManager } = await import('./agentManager');
    const { Commands } = await import('./commands');
    const { fakeQuery } = await import('./testing');
    const bridge = makeBridge();
    const { queryFn, sessions } = fakeQuery();
    const manager = new AgentManager(queryFn, {
      globalMode: 'manual',
      projectModes: {},
      rules: () => ({ deny: [], ask: [] }),
    });
    const commands: InstanceType<typeof Commands> = new Commands(
      manager,
      {
        say: speakAndReport(bridge, () => commands),
        epoch: () => bridge.latestEpoch,
      },
      () => {},
    );
    // Each request read out as it comes, as if the user had asked about it
    // ("allow billing" reads out one not heard yet): these tests are about
    // what may answer a prompt that was read out.
    manager.on('approval', (project: string, approval) => {
      commands.announce(project, approval);
      commands.readOut(project, approval);
    });
    bridge.on('disconnected', () => commands.spokeOther());
    manager.start('billing', '/dev/billing', 'task');
    const ask = () =>
      sessions[0].options.canUseTool!('Bash', { command: 'npm install' }, {
        signal: new AbortController().signal,
        toolUseID: 't',
      } as never);
    return { bridge, manager, commands, ask };
  }

  it('a prompt cut off by a dropped channel needs the named form after the reconnect', async () => {
    vi.useFakeTimers();
    const { bridge, manager, commands, ask } = await wired();
    bridge.connect('http://127.0.0.1:1', 's');
    FakeSocket.made[0].open();
    FakeSocket.made[0].receive({ type: 'hello', epoch: 5, session: true });
    void ask();
    expect(FakeSocket.made[0].sent).toHaveLength(1); // the prompt went out
    FakeSocket.made[0].drop();
    vi.advanceTimersByTime(500);
    FakeSocket.made[1].open();
    FakeSocket.made[1].receive({ type: 'hello', epoch: 5, session: true });
    // The user's next turn would have bound to the prompt.
    commands.handle('yes', { epoch: 6, overlap: false });
    expect(manager.get('billing')!.approvals).toHaveLength(1);
    commands.handle('allow billing', { epoch: 7, overlap: false });
    expect(manager.get('billing')!.approvals).toHaveLength(0);
  });

  it('a new address while a prompt waits drops the binding too', async () => {
    const { bridge, manager, commands, ask } = await wired();
    bridge.connect('http://127.0.0.1:1', 's');
    FakeSocket.made[0].open();
    void ask();
    bridge.connect('http://127.0.0.1:2', 't'); // the voice process restarted
    FakeSocket.made[1].open();
    commands.handle('yes', { epoch: 1, overlap: false });
    expect(manager.get('billing')!.approvals).toHaveLength(1);
  });

  it('connecting again to the same address keeps the channel and the binding', async () => {
    const { bridge, manager, commands, ask } = await wired();
    const events = watch(bridge);
    bridge.connect('http://127.0.0.1:1', 's');
    FakeSocket.made[0].open();
    FakeSocket.made[0].receive({ type: 'hello', epoch: 0, session: true });
    void ask();
    bridge.connect('http://127.0.0.1:1', 's');
    expect(FakeSocket.made).toHaveLength(1);
    expect(events).toEqual(['connected']);
    commands.handle('yes', { epoch: 1, overlap: false });
    expect(manager.get('billing')!.approvals).toHaveLength(0);
  });
});

// --- Test engineer, round 3 ---------------------------------------------------

describe("VoiceBridge, round 3: main's wiring (voiceLost on a lost channel)", () => {
  // As in main.ts: a lost channel calls voiceLost(), and the conversation
  // routes transcripts to Commands.
  async function wired() {
    const { AgentManager } = await import('./agentManager');
    const { Commands } = await import('./commands');
    const { LINES } = await import('./permissions');
    const { fakeQuery } = await import('./testing');
    const bridge = makeBridge();
    const { queryFn, sessions } = fakeQuery();
    const manager = new AgentManager(queryFn, {
      globalMode: 'manual',
      projectModes: {},
      rules: () => ({ deny: [], ask: [] }),
    });
    const said: string[] = [];
    const speak = speakAndReport(bridge, () => commands);
    const commands: InstanceType<typeof Commands> = new Commands(
      manager,
      {
        say: (text, options) => {
          said.push(text);
          return speak(text, options);
        },
        epoch: () => bridge.latestEpoch,
      },
      () => {},
    );
    // Each request read out as it comes, as if the user had asked about it
    // ("allow billing" reads out one not heard yet): these tests are about
    // what may answer a prompt that was read out.
    manager.on('approval', (project: string, approval) => {
      commands.announce(project, approval);
      commands.readOut(project, approval);
    });
    bridge.on('disconnected', () => commands.voiceLost());
    manager.start('billing', '/dev/billing', 'task');
    const ask = (command: string) =>
      sessions[0].options.canUseTool!('Bash', { command }, {
        signal: new AbortController().signal,
        toolUseID: 't',
      } as never);
    const left = () => manager.get('billing')!.approvals.map((a) => a.full);
    return { bridge, commands, ask, said, left, LINES };
  }

  it('after a drop, only a prompt sent after the reconnect can be answered by voice', async () => {
    vi.useFakeTimers();
    const { bridge, commands, ask, left } = await wired();
    bridge.connect('http://127.0.0.1:1', 's');
    FakeSocket.made[0].open();
    FakeSocket.made[0].receive({ type: 'hello', epoch: 5, session: true });
    void ask('npm install'); // sent; the channel drops with it queued
    FakeSocket.made[0].drop();
    vi.advanceTimersByTime(500);
    FakeSocket.made[1].open();
    FakeSocket.made[1].receive({ type: 'hello', epoch: 5, session: true });
    commands.handle('allow billing', { epoch: 6, overlap: false });
    expect(left()).toEqual(['npm install']);
    const fresh = ask('git push'); // spoken on the new channel
    expect(JSON.parse(FakeSocket.made[1].sent.at(-1)!).text).toContain(
      'wants to run git',
    );
    commands.handle('allow billing', { epoch: 7, overlap: false });
    expect((await fresh)?.behavior).toBe('allow');
    expect(left()).toEqual(['npm install']);
  });

  it('a prompt asked while the channel is down is never spoken, and needs the card', async () => {
    vi.useFakeTimers();
    const { bridge, commands, ask, said, left, LINES } = await wired();
    bridge.connect('http://127.0.0.1:1', 's');
    FakeSocket.made[0].open();
    FakeSocket.made[0].receive({ type: 'hello', epoch: 5, session: true });
    FakeSocket.made[0].drop();
    void ask('npm install'); // nowhere to say it
    vi.advanceTimersByTime(500);
    FakeSocket.made[1].open();
    FakeSocket.made[1].receive({ type: 'hello', epoch: 5, session: true });
    expect(FakeSocket.made[1].sent).toEqual([]);
    commands.handle('yes', { epoch: 6, overlap: false });
    expect(said.at(-1)).toBe(LINES.whichAgent);
    commands.handle('allow billing', { epoch: 7, overlap: false });
    expect(left()).toEqual(['npm install']);
  });

  // BUG (round 3, low): the channel counts as open from the socket's open
  // event, before Python's hello says which epoch it is at. A prompt sent
  // in between is tagged with the old process's epoch; a restarted voice
  // process (its epoch starts from the clock) drops it as stale, between
  // turns, so no turn is flagged. Main still records it as spoken before
  // the next turn, and "allow billing" then answers it unheard. The window
  // is one message long. Fix: have say() return false (not spoken) until
  // the current socket's hello has arrived.
  it('a prompt sent before the hello of a restarted process is never answered by voice', async () => {
    vi.useFakeTimers();
    const { bridge, commands, ask, left } = await wired();
    bridge.connect('http://127.0.0.1:1', 's');
    FakeSocket.made[0].open();
    FakeSocket.made[0].receive({ type: 'hello', epoch: 5, session: true });
    FakeSocket.made[0].drop();
    vi.advanceTimersByTime(500);
    FakeSocket.made[1].open();
    void ask('rm -rf build'); // tagged epoch 5: the new process drops it
    FakeSocket.made[1].receive({ type: 'hello', epoch: 9000, session: true });
    commands.handle('allow billing', { epoch: 9001, overlap: false });
    expect(left()).toEqual(['rm -rf build']);
  });
});

// --- Test engineer, Phase 5: the 'spoken' report and say options -------------

describe('VoiceBridge, Phase 5 test engineer: spoken reports', () => {
  it('parses a spoken report with a valid id and epoch only', () => {
    expect(parseIncoming('{"type":"spoken","id":"req-1","epoch":7}')).toEqual({
      type: 'spoken',
      id: 'req-1',
      epoch: 7,
    });
    expect(
      parseIncoming(
        JSON.stringify({ type: 'spoken', id: 'x'.repeat(64), epoch: 1 }),
      ),
    ).toEqual({ type: 'spoken', id: 'x'.repeat(64), epoch: 1 });
    for (const bad of [
      { type: 'spoken', epoch: 1 },
      { type: 'spoken', id: '', epoch: 1 },
      { type: 'spoken', id: 5, epoch: 1 },
      { type: 'spoken', id: null, epoch: 1 },
      { type: 'spoken', id: 'x'.repeat(65), epoch: 1 },
      { type: 'spoken', id: 'req-1' },
      { type: 'spoken', id: 'req-1', epoch: true },
      { type: 'spoken', id: 'req-1', epoch: '1' },
      { type: 'spoken', id: 'req-1', epoch: 1.5 },
    ])
      expect(parseIncoming(JSON.stringify(bad))).toBeUndefined();
  });

  it('emits spoken with its id and epoch, and follows its epoch', () => {
    const bridge = makeBridge();
    const seen: unknown[] = [];
    bridge.on('spoken', (id, epoch) => seen.push([id, epoch]));
    bridge.connect('http://127.0.0.1:1', 's');
    const [socket] = FakeSocket.made;
    socket.open();
    socket.receive({ type: 'hello', epoch: 4, session: true });
    socket.receive({ type: 'spoken', id: 'req-1', epoch: 6 });
    socket.receive({ type: 'spoken', id: '', epoch: 9 }); // ignored
    expect(seen).toEqual([['req-1', 6]]);
    expect(bridge.latestEpoch).toBe(6);
  });

  it('sends prompt, announce and id only when set, and cuts the id', () => {
    const bridge = makeBridge();
    bridge.connect('http://127.0.0.1:1', 's');
    const [socket] = FakeSocket.made;
    socket.open();
    socket.receive({ type: 'hello', epoch: 1, session: true });
    const options: SayOptions[] = [
      { announce: true },
      { prompt: true, id: 'req-1' },
      { prompt: false, announce: false, id: '' },
      { id: 'y'.repeat(80) },
    ];
    for (const o of options) bridge.say('Hi.', 1, o);
    expect(socket.sent.map((s) => JSON.parse(s))).toEqual([
      { type: 'say', text: 'Hi.', epoch: 1, announce: true },
      { type: 'say', text: 'Hi.', epoch: 1, prompt: true, id: 'req-1' },
      { type: 'say', text: 'Hi.', epoch: 1 },
      { type: 'say', text: 'Hi.', epoch: 1, id: 'y'.repeat(64) },
    ]);
  });

  it('with no session attached a prompt is still sent but reported unspoken', () => {
    const bridge = makeBridge();
    bridge.connect('http://127.0.0.1:1', 's');
    const [socket] = FakeSocket.made;
    socket.open();
    socket.receive({ type: 'hello', epoch: 1, session: false });
    expect(bridge.say('Hi.', 1, { prompt: true, id: 'a' })).toBe(false);
    expect(socket.sent).toHaveLength(1);
    socket.receive({ type: 'session', epoch: 1, up: true });
    expect(bridge.say('Hi.', 1, { prompt: true, id: 'b' })).toBe(true);
  });
});

describe('VoiceBridge, Phase 5 round 1: session up', () => {
  it('says when a voice session is attached again, once per change', () => {
    const bridge = makeBridge();
    let ups = 0;
    bridge.on('session-up', () => ups++);
    bridge.connect('http://127.0.0.1:1', 's');
    FakeSocket.made[0].open();
    FakeSocket.made[0].receive({ type: 'hello', epoch: 1, session: false });
    expect(ups).toBe(0);
    FakeSocket.made[0].receive({ type: 'session', epoch: 1, up: true });
    FakeSocket.made[0].receive({ type: 'session', epoch: 1, up: true });
    expect(ups).toBe(1);
    FakeSocket.made[0].receive({ type: 'session', epoch: 1, up: false });
    FakeSocket.made[0].receive({ type: 'session', epoch: 1, up: true });
    expect(ups).toBe(2);
  });
});

describe('VoiceBridge, final review: a session taking over from another', () => {
  it('counts as the old one lost and a new one up', () => {
    const bridge = makeBridge();
    const events: string[] = [];
    bridge.on('session-lost', () => events.push('lost'));
    bridge.on('session-up', () => events.push('up'));
    bridge.connect('http://127.0.0.1:1', 's');
    FakeSocket.made[0].open();
    FakeSocket.made[0].receive({
      type: 'hello',
      epoch: 1,
      session: true,
      sessionId: 3,
    });
    FakeSocket.made[0].receive({ type: 'session', epoch: 1, up: true, id: 3 });
    expect(events).toEqual(['up']);
    FakeSocket.made[0].receive({ type: 'session', epoch: 1, up: true, id: 4 });
    expect(events).toEqual(['up', 'lost', 'up']);
    FakeSocket.made[0].receive({ type: 'session', epoch: 1, up: false, id: 4 });
    expect(events).toEqual(['up', 'lost', 'up', 'lost']);
  });
});

describe('VoiceBridge: taking back held lines (unsay)', () => {
  const sent = (socket: FakeSocket) => socket.sent.map((s) => JSON.parse(s));

  it('names the ids to drop, cut as say() cuts them, and only valid ones', () => {
    const bridge = makeBridge();
    bridge.connect('http://127.0.0.1:1', 's');
    const [socket] = FakeSocket.made;
    socket.open();
    bridge.unsay(['req-1']);
    bridge.unsay(['', 'y'.repeat(80), 5 as unknown as string]);
    bridge.unsay([]);
    bridge.unsay(['']);
    expect(sent(socket)).toEqual([
      { type: 'unsay', ids: ['req-1'] },
      { type: 'unsay', ids: ['y'.repeat(64)] },
    ]);
  });

  it(`names at most ${MAX_UNSAY} ids at once`, () => {
    const bridge = makeBridge();
    bridge.connect('http://127.0.0.1:1', 's');
    const [socket] = FakeSocket.made;
    socket.open();
    bridge.unsay(Array.from({ length: MAX_UNSAY + 5 }, (_, i) => `id-${i}`));
    expect(sent(socket)[0].ids).toHaveLength(MAX_UNSAY);
  });

  it('sends nothing while not connected, and still sends while dictating', () => {
    const bridge = makeBridge();
    bridge.unsay(['a']);
    bridge.connect('http://127.0.0.1:1', 's');
    const [socket] = FakeSocket.made;
    bridge.unsay(['b']); // still connecting
    socket.open();
    bridge.setSpeaking(false); // lines held from before still wait
    bridge.unsay(['c']);
    expect(sent(socket)).toEqual([{ type: 'unsay', ids: ['c'] }]);
  });

  // As main.ts wires it: a request that stops waiting, however it stops,
  // takes back its prompt if the voice process still holds it.
  it('takes back the prompt of a request answered on the card', async () => {
    const { AgentManager } = await import('./agentManager');
    const { Commands } = await import('./commands');
    const { fakeQuery } = await import('./testing');
    const bridge = makeBridge();
    const { queryFn, sessions } = fakeQuery();
    const manager = new AgentManager(queryFn, {
      globalMode: 'manual',
      projectModes: {},
      rules: () => ({ deny: [], ask: [] }),
    });
    const commands = new Commands(
      manager,
      {
        say: (text, options) => bridge.say(text, bridge.latestEpoch, options),
        epoch: () => bridge.latestEpoch,
      },
      () => {},
    );
    manager.on('approval', (project: string, approval) =>
      commands.announce(project, approval),
    );
    manager.on('settled', (_agent: string, id: string) => {
      bridge.unsay([id]);
      commands.forget(id);
    });
    bridge.connect('http://127.0.0.1:1', 's');
    const [socket] = FakeSocket.made;
    socket.open();
    socket.receive({ type: 'hello', epoch: 5, session: true });
    manager.start('billing', '/dev/billing', 'task');
    void sessions[0].options.canUseTool!('Bash', { command: 'npm install' }, {
      signal: new AbortController().signal,
      toolUseID: 't',
    } as never);
    expect(sent(socket)).toEqual([]); // a new request is not read out
    commands.handle('allow billing', { epoch: 6, overlap: false }); // held
    const [prompt] = sent(socket);
    expect(prompt).toMatchObject({ type: 'say', prompt: true });
    manager.answer('billing', prompt.id, false); // a click
    expect(sent(socket).at(-1)).toEqual({ type: 'unsay', ids: [prompt.id] });
  });
});
