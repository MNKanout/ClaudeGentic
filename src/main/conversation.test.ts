import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import type { McpSdkServerConfigWithInstance } from '@anthropic-ai/claude-agent-sdk';
import { Conversation, FAILURE_LINE } from './conversation';
import { Orchestrator } from './orchestrator';
import { fakeQuery, tick } from './testing';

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

describe('Conversation, more cases', () => {
  it('tags a whole reply with its turn until the next turn is heard', () => {
    const { orchestrator, bridge } = setup();
    bridge.emit('transcript', 'status', 1);
    orchestrator.emit('sentence', 'Billing is working.');
    bridge.emit('user-speaking', 2, true); // talked over: dropped by Python
    orchestrator.emit('sentence', 'It started at ten.');
    bridge.emit('transcript', 'and website?', 2);
    orchestrator.emit('sentence', 'Website is idle.');
    expect(bridge.said).toEqual([
      ['Billing is working.', 1],
      ['It started at ten.', 1],
      ['Website is idle.', 2],
    ]);
    expect(orchestrator.sent).toEqual(['status', 'and website?']);
  });

  it('notes an interruption once, and interrupts once, when both apply', () => {
    const { orchestrator, bridge, transcript } = setup();
    bridge.emit('transcript', 'tell me everything', 1);
    bridge.emit('user-speaking', 2, true);
    expect(orchestrator.interrupts).toBe(1);
    expect(transcript.filter(([speaker]) => speaker === 'system')).toEqual([
      ['system', 'Reply interrupted.', undefined],
    ]);
  });

  it('speaks a typed reply for the restarted voice process', () => {
    const { orchestrator, bridge, conversation } = setup();
    bridge.emit('transcript', 'hello', 5);
    bridge.latestEpoch = 0; // the voice process restarted and said hello
    conversation.typed('status');
    orchestrator.emit('sentence', 'Nothing is running.');
    expect(bridge.said).toEqual([['Nothing is running.', 0]]);
  });

  it('answers a spoken turn that follows a typed message for that turn', () => {
    const { orchestrator, bridge, conversation, transcript } = setup();
    bridge.latestEpoch = 2;
    conversation.typed('first');
    bridge.emit('transcript', 'second', 3);
    orchestrator.emit('sentence', 'Done.');
    expect(bridge.said).toEqual([['Done.', 3]]);
    expect(transcript).toEqual([
      ['you', 'first', undefined],
      ['you', 'second', 'voice'],
    ]);
  });

  it('says out loud when something failed', () => {
    const { orchestrator, bridge } = setup();
    bridge.latestEpoch = 9;
    orchestrator.emit('failure', 'The orchestrator failed: boom');
    expect(bridge.said).toEqual([[FAILURE_LINE, 9]]);
  });
});

describe('Conversation, failures said out loud', () => {
  function withRealOrchestrator() {
    const { queryFn, sessions } = fakeQuery();
    const orchestrator = new Orchestrator(
      queryFn,
      { type: 'sdk', name: 'o' } as unknown as McpSdkServerConfigWithInstance,
      'haiku',
    );
    const bridge = new FakeBridge();
    const transcript: string[] = [];
    orchestrator.on('failure', (text: string) => transcript.push(text));
    const conversation = new Conversation(orchestrator, bridge, () => {});
    return { orchestrator, sessions, bridge, transcript, conversation };
  }

  it('says the failure line once for an API error that ends the turn', async () => {
    const { sessions, bridge, transcript } = withRealOrchestrator();
    bridge.latestEpoch = 4;
    bridge.emit('transcript', 'status please', 4);
    sessions[0].emit({
      type: 'assistant',
      parent_tool_use_id: null,
      error: 'authentication_failed',
      message: { content: [{ type: 'text', text: 'Invalid API key' }] },
    });
    sessions[0].emit({
      type: 'result',
      subtype: 'success',
      is_error: true,
      result: 'Invalid API key',
      api_error: 'authentication_failed',
    });
    await tick();
    expect(bridge.said).toEqual([[FAILURE_LINE, 4]]);
    expect(transcript).toHaveLength(1);
  });

  it('never speaks the raw API error text as a reply', async () => {
    const { sessions, bridge } = withRealOrchestrator();
    bridge.emit('transcript', 'hi', 1);
    sessions[0].emit({
      type: 'assistant',
      parent_tool_use_id: null,
      error: 'rate_limit',
      message: { content: [{ type: 'text', text: 'API Error: 429' }] },
    });
    await tick();
    expect(bridge.said.map(([text]) => text)).toEqual([FAILURE_LINE]);
  });

  it('says it each time the stopped orchestrator is asked again', async () => {
    const { orchestrator, sessions, bridge } = withRealOrchestrator();
    orchestrator.start();
    sessions[0].emit({ type: 'system', subtype: 'init', apiKeySource: 'user' });
    await tick();
    await tick();
    bridge.latestEpoch = 7;
    bridge.emit('transcript', 'hello?', 7);
    expect(bridge.said).toEqual([
      [FAILURE_LINE, 0],
      [FAILURE_LINE, 7],
    ]);
  });

  it('says the failure for the latest turn, not the turn the reply was for', () => {
    const { orchestrator, bridge } = setup();
    bridge.emit('transcript', 'first', 1);
    bridge.latestEpoch = 2; // the user has started another turn since
    orchestrator.emit('failure', 'The orchestrator failed: boom');
    orchestrator.emit('sentence', 'Late.');
    expect(bridge.said).toEqual([
      [FAILURE_LINE, 2],
      ['Late.', 1],
    ]);
  });
});
