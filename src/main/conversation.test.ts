import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import { Conversation } from './conversation';

class FakeOrchestrator extends EventEmitter {
  sent: string[] = [];
  interrupts = 0;
  busy = false;
  send(text: string) {
    this.sent.push(text);
    this.busy = true;
  }
  async interrupt() {
    this.interrupts++;
  }
  isBusy() {
    return this.busy;
  }
}

class FakeBridge extends EventEmitter {
  latestEpoch = 0;
  said: [string, number][] = [];
  say(text: string, epoch: number) {
    this.said.push([text, epoch]);
  }
}

function setup() {
  const orchestrator = new FakeOrchestrator();
  const bridge = new FakeBridge();
  const transcript: [string, string, string | undefined][] = [];
  const conversation = new Conversation(orchestrator, bridge, (s, t, v) =>
    transcript.push([s, t, v]),
  );
  return { orchestrator, bridge, transcript, conversation };
}

describe('Conversation', () => {
  it('sends a spoken turn to the orchestrator and speaks the reply for that turn', () => {
    const { orchestrator, bridge, transcript } = setup();
    bridge.latestEpoch = 4;
    bridge.emit('transcript', 'start an agent in vo sandbox', 4);
    expect(orchestrator.sent).toEqual(['start an agent in vo sandbox']);
    expect(transcript).toEqual([
      ['you', 'start an agent in vo sandbox', 'voice'],
    ]);
    orchestrator.emit('sentence', 'On it, starting vo-sandbox.');
    expect(bridge.said).toEqual([['On it, starting vo-sandbox.', 4]]);
  });

  it('interrupts a busy orchestrator when the user starts talking', () => {
    const { orchestrator, bridge, transcript } = setup();
    bridge.emit('transcript', 'what is the status', 1);
    bridge.latestEpoch = 2;
    bridge.emit('user-speaking', 2, false);
    expect(orchestrator.interrupts).toBe(1);
    expect(transcript.at(-1)).toEqual([
      'system',
      'Reply interrupted.',
      undefined,
    ]);
    // The rest of the old reply is still tagged with the old turn, so the
    // voice process drops it.
    orchestrator.emit('sentence', 'Late sentence.');
    expect(bridge.said).toEqual([['Late sentence.', 1]]);
  });

  it('does not interrupt when nothing is in progress', () => {
    const { orchestrator, bridge, transcript } = setup();
    bridge.emit('user-speaking', 1, false);
    expect(orchestrator.interrupts).toBe(0);
    expect(transcript).toEqual([]);
  });

  it('notes a reply cut off while it was still being spoken', () => {
    // The reply was fully written (the orchestrator is idle) but still playing.
    const { orchestrator, bridge, transcript } = setup();
    bridge.emit('user-speaking', 3, true);
    expect(orchestrator.interrupts).toBe(0);
    expect(transcript).toEqual([['system', 'Reply interrupted.', undefined]]);
  });

  it('speaks replies to typed messages for the latest turn', () => {
    const { orchestrator, bridge, conversation, transcript } = setup();
    bridge.latestEpoch = 7;
    conversation.typed('say pong');
    expect(transcript).toEqual([['you', 'say pong', undefined]]);
    orchestrator.emit('sentence', 'Pong.');
    expect(bridge.said).toEqual([['Pong.', 7]]);
  });
});
