import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import type { McpSdkServerConfigWithInstance } from '@anthropic-ai/claude-agent-sdk';
import { AgentManager } from './agentManager';
import { Commands } from './commands';
import { Conversation, FAILURE_LINE } from './conversation';
import { MORE_OFFER } from './spokenAnswer';
import { SpokenDetails } from './spokenDetails';
import { LINES } from './permissions';
import { Orchestrator } from './orchestrator';
import { fakeQuery, tick } from './testing';

class FakeOrchestrator extends EventEmitter {
  sent: string[] = [];
  interrupts = 0;
  busy = false;
  turn: 'user' | 'report' | undefined;
  turnId = 0;
  currentTurn() {
    return this.busy ? this.turn : undefined;
  }
  turnNumber() {
    return this.turnId;
  }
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
  announced: string[] = [];
  ids: string[] = [];
  unsaid: string[][] = [];
  say(
    text: string,
    epoch: number,
    options?: { announce?: boolean; id?: string },
  ) {
    this.said.push([text, epoch]);
    if (options?.announce) this.announced.push(text);
    if (options?.id) this.ids.push(options.id);
  }
  unsay(ids: string[]) {
    this.unsaid.push(ids);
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

  it('at Home, holds back a turn over the app that may be its own words', () => {
    const orchestrator = new FakeOrchestrator();
    const bridge = new FakeBridge();
    const transcript: [string, string][] = [];
    new Conversation(orchestrator, bridge, (s, t) => transcript.push([s, t]), {
      handle: () => false,
      spokeOther: () => {},
      mayBeEcho: (text) => text === 'go ahead',
    });
    bridge.emit('transcript', 'go ahead', 3, true);
    expect(orchestrator.sent).toEqual([]);
    expect(bridge.said).toEqual([[LINES.overlap, 3]]);
    expect(transcript.at(-1)).toEqual(['system', LINES.overlap]);
    // The user's own words over the app go, and so does go ahead said
    // after it.
    bridge.emit('transcript', 'no, the other project', 4, true);
    bridge.emit('transcript', 'go ahead', 5, false);
    expect(orchestrator.sent).toEqual(['no, the other project', 'go ahead']);
  });

  it("says what a lead reported at the user's next pause, and doesn't cut off one they haven't heard", () => {
    const { orchestrator, bridge, transcript } = setup();
    orchestrator.busy = true;
    orchestrator.turn = 'report';
    bridge.latestEpoch = 7;
    orchestrator.emit('sentence', 'Billing found two bugs.');
    // Held like an announcement while the user talks, not dropped.
    expect(bridge.announced).toEqual(['Billing found two bugs.']);
    expect(bridge.said).toEqual([['Billing found two bugs.', 7]]);
    // The user started talking while nothing was being said.
    bridge.emit('user-speaking', 8, false);
    expect(orchestrator.interrupts).toBe(0);
    expect(transcript).toEqual([]);
    orchestrator.emit('sentence', 'Both are fixed.');
    expect(bridge.announced).toEqual([
      'Billing found two bugs.',
      'Both are fixed.',
    ]);
  });

  it('stops a report the user talks over, held lines and all', () => {
    const { orchestrator, bridge, transcript } = setup();
    orchestrator.busy = true;
    orchestrator.turn = 'report';
    orchestrator.turnId = 3;
    orchestrator.emit('sentence', 'Billing found two bugs.');
    orchestrator.emit('sentence', 'The first is in checkout.');
    expect(bridge.ids).toEqual(['report-3-1', 'report-3-2']);
    // Talking over its first line while it plays.
    bridge.emit('user-speaking', 8, true, 'report-3-1');
    expect(orchestrator.interrupts).toBe(1);
    // The lines the voice process still holds go.
    expect(bridge.unsaid).toEqual([['report-3-1', 'report-3-2']]);
    expect(transcript).toEqual([['system', 'Reply interrupted.', undefined]]);
    // What the turn still writes before it stops isn't said.
    orchestrator.emit('sentence', 'The second is in billing.');
    expect(bridge.announced).toHaveLength(2);
    // Talking over it again changes nothing more.
    bridge.emit('user-speaking', 9, true, 'report-3-1');
    expect(orchestrator.interrupts).toBe(1);
    expect(bridge.unsaid).toHaveLength(1);
    // The next report is said.
    orchestrator.turnId = 4;
    orchestrator.emit('sentence', 'Docs is done.');
    expect(bridge.announced.at(-1)).toBe('Docs is done.');
    expect(bridge.ids.at(-1)).toBe('report-4-1');
  });

  it('stops a report whose turn already ended while its lines still play', () => {
    const { orchestrator, bridge, transcript } = setup();
    orchestrator.busy = true;
    orchestrator.turn = 'report';
    orchestrator.turnId = 3;
    orchestrator.emit('sentence', 'Billing found two bugs.');
    orchestrator.emit('sentence', 'Both are fixed.');
    // Written in full: the turn is over, its lines are still being said.
    orchestrator.busy = false;
    bridge.emit('user-speaking', 8, true, 'report-3-1');
    expect(orchestrator.interrupts).toBe(0);
    expect(bridge.unsaid).toEqual([['report-3-1', 'report-3-2']]);
    expect(transcript).toEqual([['system', 'Reply interrupted.', undefined]]);
  });

  it('cuts only the report being heard, not the next one being written', () => {
    const { orchestrator, bridge } = setup();
    orchestrator.busy = true;
    orchestrator.turn = 'report';
    orchestrator.turnId = 3;
    orchestrator.emit('sentence', 'Billing found two bugs.');
    // Report 3 is written; report 4 is being written while 3 is heard.
    orchestrator.turnId = 4;
    bridge.emit('user-speaking', 8, true, 'report-3-1');
    expect(bridge.unsaid).toEqual([['report-3-1']]);
    expect(orchestrator.interrupts).toBe(0);
    orchestrator.emit('sentence', 'Docs is done.');
    expect(bridge.announced.at(-1)).toBe('Docs is done.');
  });

  it('talking over other speech leaves a report being written alone', () => {
    const { orchestrator, bridge, transcript } = setup();
    orchestrator.busy = true;
    orchestrator.turn = 'report';
    orchestrator.turnId = 3;
    // An approval prompt was playing (its own id), not the report.
    bridge.emit('user-speaking', 8, true, 'req-1');
    expect(orchestrator.interrupts).toBe(0);
    expect(bridge.unsaid).toEqual([]);
    expect(transcript).toEqual([]);
    orchestrator.emit('sentence', 'Billing found two bugs.');
    expect(bridge.announced).toEqual(['Billing found two bugs.']);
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

describe('Conversation with commands', () => {
  function withCommands(consume: (text: string) => boolean) {
    const orchestrator = new FakeOrchestrator();
    const bridge = new FakeBridge();
    const handled: [string, unknown][] = [];
    let cleared = 0;
    const commands = {
      handle: (text: string, turn: unknown) => {
        handled.push([text, turn]);
        return consume(text);
      },
      spokeOther: () => cleared++,
    };
    const transcript: string[] = [];
    new Conversation(
      orchestrator,
      bridge,
      (_s, t) => transcript.push(t),
      commands,
    );
    return {
      orchestrator,
      bridge,
      handled,
      transcript,
      cleared: () => cleared,
    };
  }

  it('lets commands take a spoken turn first, with its overlap flag', () => {
    const { orchestrator, bridge, handled, transcript } = withCommands(
      (text) => text === 'yes',
    );
    bridge.emit('transcript', 'yes', 5, false);
    bridge.emit('transcript', 'what is billing doing', 6, false);
    // An older voice process sends no flag: counted as overlap.
    bridge.emit('transcript', 'yes', 7);
    expect(handled).toEqual([
      ['yes', { epoch: 5, overlap: false }],
      ['what is billing doing', { epoch: 6, overlap: false }],
      ['yes', { epoch: 7, overlap: true }],
    ]);
    expect(orchestrator.sent).toEqual(['what is billing doing']);
    expect(transcript).toEqual(['yes', 'what is billing doing', 'yes']);
  });

  it('lets commands take typed text too, never as overlapping', () => {
    const orchestrator = new FakeOrchestrator();
    const handled: [string, unknown][] = [];
    const conversation = new Conversation(
      orchestrator,
      new FakeBridge(),
      () => {},
      {
        handle: (text, turn) => {
          handled.push([text, turn]);
          return text === 'allow billing';
        },
        spokeOther: () => {},
      },
    );
    conversation.typed('allow billing');
    conversation.typed('status');
    expect(handled).toEqual([
      ['allow billing', { overlap: false }],
      ['status', { overlap: false }],
    ]);
    expect(orchestrator.sent).toEqual(['status']);
  });

  it('tells commands whenever the orchestrator speaks', () => {
    const { orchestrator, cleared } = withCommands(() => false);
    orchestrator.emit('sentence', 'Do you want me to start it?');
    orchestrator.emit('failure', 'boom');
    expect(cleared()).toBe(2);
  });
});

// --- Test-engineer review (Phase 4) -----------------------------------------

// The real Commands and AgentManager behind a Conversation, wired as in
// main.ts: approvals are spoken at the bridge's latest epoch.
describe('Conversation, review: approvals end to end', () => {
  function wired() {
    const orchestrator = new FakeOrchestrator();
    const bridge = new FakeBridge();
    bridge.latestEpoch = 10;
    const { queryFn, sessions } = fakeQuery();
    const manager = new AgentManager(queryFn);
    const commands: Commands = new Commands(
      manager,
      {
        // The voice process reports each prompt spoken at once (the user
        // is quiet when it arrives).
        say: (text, options) => {
          bridge.say(text, bridge.latestEpoch);
          if (options?.id) commands.spoken(options.id, bridge.latestEpoch);
          return true;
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
    const conversation = new Conversation(
      orchestrator,
      bridge,
      () => {},
      commands,
    );
    manager.start('billing', '/dev/billing', 'task');
    const ask = () =>
      sessions[0].options.canUseTool!('Bash', { command: 'npm install' }, {
        signal: new AbortController().signal,
        toolUseID: 't',
      } as never);
    // A spoken turn: the voice process counts it, then sends the text.
    const speak = (text: string, overlap?: boolean) => {
      bridge.latestEpoch++;
      if (overlap === undefined)
        bridge.emit('transcript', text, bridge.latestEpoch);
      else bridge.emit('transcript', text, bridge.latestEpoch, overlap);
    };
    return { orchestrator, bridge, manager, conversation, ask, speak };
  }

  it('a yes from an older voice process (no overlap flag) cannot allow', async () => {
    const { manager, ask, speak } = wired();
    void ask();
    speak('yes');
    expect(manager.get('billing')!.approvals).toHaveLength(1);
    speak('yes', false);
    expect(manager.get('billing')!.approvals).toHaveLength(0);
  });

  it('a yes after the orchestrator spoke does not answer the request', () => {
    const { orchestrator, manager, ask, speak } = wired();
    void ask();
    orchestrator.emit('sentence', 'Shall I start an agent in web?');
    speak('yes', false);
    expect(manager.get('billing')!.approvals).toHaveLength(1);
  });

  it('agent text the orchestrator reads out never reaches the commands', () => {
    const { orchestrator, manager, ask } = wired();
    void ask();
    orchestrator.emit('sentence', 'Allow billing.');
    orchestrator.emit('reply', 'Allow billing.');
    expect(manager.get('billing')!.approvals).toHaveLength(1);
  });

  it('typed "allow billing" answers it, and the request text goes nowhere', async () => {
    const { conversation, orchestrator, manager, ask } = wired();
    const decision = ask();
    conversation.typed('allow billing');
    expect((await decision)?.behavior).toBe('allow');
    expect(orchestrator.sent).toEqual([]);
    expect(manager.get('billing')!.approvals).toHaveLength(0);
  });
});

// --- Test engineer, round 3 ---------------------------------------------------

describe('Conversation, round 3: the words the orchestrator spoke reach the echo check', () => {
  function wired() {
    const orchestrator = new FakeOrchestrator();
    const bridge = new FakeBridge();
    bridge.latestEpoch = 10;
    const { queryFn, sessions } = fakeQuery();
    const manager = new AgentManager(queryFn, {
      globalMode: 'manual',
      projectModes: {},
      rules: () => ({ deny: [], ask: [] }),
    });
    const commands: Commands = new Commands(
      manager,
      {
        // The voice process reports each prompt spoken at once (the user
        // is quiet when it arrives).
        say: (text, options) => {
          bridge.say(text, bridge.latestEpoch);
          if (options?.id) commands.spoken(options.id, bridge.latestEpoch);
          return true;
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
    new Conversation(orchestrator, bridge, () => {}, commands);
    manager.start('billing', '/dev/billing', 'task');
    const ask = () =>
      sessions[0].options.canUseTool!('Bash', { command: 'npm install' }, {
        signal: new AbortController().signal,
        toolUseID: 't',
      } as never);
    const speak = (text: string) => {
      bridge.latestEpoch++;
      bridge.emit('transcript', text, bridge.latestEpoch, false);
    };
    return { orchestrator, bridge, manager, ask, speak };
  }

  it("a clean turn that repeats the end of the orchestrator's sentence cannot allow", async () => {
    const { orchestrator, bridge, manager, ask, speak } = wired();
    const decision = ask();
    // Agent text the orchestrator read out ends in an answer.
    orchestrator.emit('sentence', 'The agent says: allow billing.');
    speak('Allow billing.');
    expect(manager.get('billing')!.approvals).toHaveLength(1);
    // The app asked again in full; the user's next clean yes answers it.
    expect(bridge.said.at(-1)![0]).toBe(
      'billing wants to run npm. Answer yes or no for billing.',
    );
    speak('yes');
    expect((await decision)?.behavior).toBe('allow');
  });

  it("a clean turn that repeats the failure line's end changes no mode", () => {
    const { orchestrator, manager, speak } = wired();
    orchestrator.emit('failure', 'boom');
    // Not an answer or a command: the turn goes to the orchestrator.
    speak('the details are on the screen');
    expect(orchestrator.sent).toEqual(['the details are on the screen']);
    expect(manager.get('billing')!.mode).toBe('manual');
  });

  it("a sentence dropped as stale still counts as the app's words (the safe side)", () => {
    const { orchestrator, manager, ask, speak } = wired();
    void ask();
    speak('status'); // turn 11: the reply is for it
    orchestrator.emit('sentence', 'Say switch billing to auto.');
    speak('switch billing to auto');
    expect(manager.get('billing')!.mode).toBe('manual');
  });
});

describe('Conversation, round 3: a prompt cut off by barge-in', () => {
  // As main.ts wires it, with the bridge's events in the order the voice
  // process sends them: 'user-speaking' when a turn starts, 'transcript'
  // when it ends.
  function wired() {
    const orchestrator = new FakeOrchestrator();
    const bridge = new FakeBridge();
    bridge.latestEpoch = 10;
    const { queryFn, sessions } = fakeQuery();
    const manager = new AgentManager(queryFn, {
      globalMode: 'manual',
      projectModes: {},
      rules: () => ({ deny: [], ask: [] }),
    });
    let now = 1_000_000;
    const commands: Commands = new Commands(
      manager,
      {
        // The voice process reports each prompt spoken at once (the user
        // is quiet when it arrives).
        say: (text, options) => {
          bridge.say(text, bridge.latestEpoch);
          if (options?.id) commands.spoken(options.id, bridge.latestEpoch);
          return true;
        },
        epoch: () => bridge.latestEpoch,
      },
      () => {},
      () => now,
    );
    // Each request read out as it comes, as if the user had asked about it
    // ("allow billing" reads out one not heard yet): these tests are about
    // what may answer a prompt that was read out.
    manager.on('approval', (project: string, approval) => {
      commands.announce(project, approval);
      commands.readOut(project, approval);
    });
    new Conversation(orchestrator, bridge, () => {}, commands);
    manager.start('billing', '/dev/billing', 'task');
    const ask = (command: string) =>
      sessions[0].options.canUseTool!('Bash', { command }, {
        signal: new AbortController().signal,
        toolUseID: 't',
      } as never);
    const turnStarts = (interrupted: boolean) => {
      bridge.latestEpoch++;
      bridge.emit('user-speaking', bridge.latestEpoch, interrupted);
    };
    const turnEnds = (text: string, overlap: boolean) =>
      bridge.emit('transcript', text, bridge.latestEpoch, overlap);
    const later = (ms: number) => (now += ms);
    return { manager, ask, turnStarts, turnEnds, later };
  }

  // BUG (round 3, important): a prompt counts as heard once it is sent.
  // Billing asked twice (A played, B queued behind it); the user talked
  // over B, which the voice process then dropped. Their next, clean "allow
  // billing" means A, the one they heard, but B is the one heard last, so
  // B (never heard) is allowed. The voiceLost() fix covers a dropped
  // channel only. Fix: when a turn starts over the app (interrupted, or a
  // turn that overlaps), forget `heard`/`spokenAt` for prompts sent before
  // it began, so a named allow can't take them unheard.
  it('a prompt the user talked over is not the one "allow billing" answers later', async () => {
    const { manager, ask, turnStarts, turnEnds, later } = wired();
    void ask('npm install'); // A: played
    const cut = ask('rm -rf build'); // B: queued, then cut off
    later(3_000);
    turnStarts(true); // the user talks over B
    turnEnds('what is going on', true);
    turnStarts(false);
    turnEnds('allow billing', false);
    let allowed = false;
    void cut.then((r) => (allowed = r?.behavior === 'allow'));
    await tick();
    expect(allowed).toBe(false);
    expect(
      manager.get('billing')!.approvals.some((a) => a.full === 'rm -rf build'),
    ).toBe(true);
  });

  // The same with a cough: the interruption leaves no transcript at all.
  it('a prompt cut off by a turn with no words is not answered by a later "allow billing"', async () => {
    const { manager, ask, turnStarts, turnEnds, later } = wired();
    void ask('npm install');
    const cut = ask('rm -rf build');
    later(3_000);
    turnStarts(true); // a cough: no transcript follows
    turnStarts(false);
    turnEnds('allow billing', false);
    let allowed = false;
    void cut.then((r) => (allowed = r?.behavior === 'allow'));
    await tick();
    expect(allowed).toBe(false);
    expect(
      manager.get('billing')!.approvals.some((a) => a.full === 'rm -rf build'),
    ).toBe(true);
  });

  it('a prompt that played before an uninterrupted turn is still answered by name', async () => {
    const { manager, ask, turnStarts, turnEnds, later } = wired();
    const played = ask('npm install');
    later(5_000); // the prompt has long finished playing
    turnStarts(false);
    turnEnds('allow billing', false);
    expect((await played)?.behavior).toBe('allow');
    expect(manager.get('billing')!.approvals).toEqual([]);
  });
});

// --- Phase 5: talking to one agent (its card was clicked) ---------------------

describe('Conversation, Phase 5: a targeted agent', () => {
  function targeted(running = true) {
    const orchestrator = new FakeOrchestrator();
    const bridge = new FakeBridge();
    const transcript: [string, string][] = [];
    const sent: [string, string][] = [];
    const handled: string[] = [];
    const commands = {
      echo: false,
      maybe: false,
      handle: (text: string) => {
        if (text.startsWith('allow ')) {
          handled.push(text);
          return true;
        }
        return false;
      },
      spokeOther: () => {},
      isEcho(_text: string) {
        return this.echo;
      },
      mayBeEcho(_text: string) {
        return this.maybe;
      },
    };
    const notices: [string, string | undefined][] = [];
    const target = {
      project: 'billing' as string | undefined,
      current() {
        return this.project;
      },
      send: (project: string, text: string): true | string => {
        if (!running) return LINES.notRunning(project);
        sent.push([project, text]);
        return true;
      },
      notice: (name: string, text: string | undefined) =>
        void notices.push([name, text]),
    };
    new Conversation(
      orchestrator,
      bridge,
      (s, t) => transcript.push([s, t]),
      commands,
      target,
    );
    return {
      orchestrator,
      bridge,
      transcript,
      sent,
      handled,
      commands,
      target,
      notices,
    };
  }

  it('sends a spoken turn to the agent, not the orchestrator, and says nothing back: the agent answers', () => {
    const { orchestrator, bridge, sent } = targeted();
    bridge.emit('transcript', 'run the tests', 3, false);
    expect(sent).toEqual([['billing', 'run the tests']]);
    expect(orchestrator.sent).toEqual([]);
    expect(bridge.said).toEqual([]);
  });

  it("keeps words for the agent out of Home's transcript: its own conversation shows them", () => {
    const { bridge, transcript, notices } = targeted();
    bridge.emit('transcript', 'run the tests', 3, false);
    expect(transcript).toEqual([]);
    // Delivered: any earlier "not delivered" line in its conversation goes.
    expect(notices).toEqual([['billing', undefined]]);
  });

  it('typed text goes to the agent too', () => {
    const orchestrator = new FakeOrchestrator();
    const bridge = new FakeBridge();
    const sent: string[] = [];
    const conversation = new Conversation(
      orchestrator,
      bridge,
      () => {},
      undefined,
      {
        current: () => 'billing',
        send: (_p, text) => (sent.push(text), true),
      },
    );
    conversation.typed('add a test');
    expect(sent).toEqual(['add a test']);
    expect(orchestrator.sent).toEqual([]);
  });

  it("never sends a turn that is the app's own voice coming back", () => {
    const { bridge, sent, transcript, commands, notices } = targeted();
    commands.echo = true;
    bridge.emit('transcript', 'billing is done', 3, true); // over the app
    bridge.emit('transcript', 'billing is done', 4, false); // just after it
    expect(sent).toEqual([]);
    // Said, and shown in billing's conversation, not at Home.
    expect(bridge.said).toEqual([
      [LINES.overlap, 3],
      [LINES.overlap, 4],
    ]);
    expect(notices).toEqual([
      ['billing', LINES.overlap],
      ['billing', LINES.overlap],
    ]);
    expect(transcript).toEqual([]);
  });

  // The user talks over a long or wrong answer to stop it and say
  // something else: their words go, without waiting for the app to finish.
  it('sends what the user said over the app to the agent', () => {
    const { bridge, sent, notices } = targeted();
    bridge.emit('transcript', "stop, that's not what I meant", 3, true);
    expect(sent).toEqual([['billing', "stop, that's not what I meant"]]);
    expect(bridge.said).toEqual([]);
    expect(notices).toEqual([['billing', undefined]]);
  });

  it('holds back a turn over the app that may be its own words, and only over it', () => {
    const { bridge, sent, commands, notices } = targeted();
    commands.maybe = true;
    bridge.emit('transcript', 'go ahead', 3, true);
    expect(sent).toEqual([]);
    expect(notices).toEqual([['billing', LINES.overlap]]);
    // Not over the app: the user's own words.
    bridge.emit('transcript', 'go ahead', 4, false);
    expect(sent).toEqual([['billing', 'go ahead']]);
  });

  it('approval answers and mode commands still go to main first', () => {
    const { bridge, sent, handled } = targeted();
    bridge.emit('transcript', 'allow billing', 3, false);
    expect(handled).toEqual(['allow billing']);
    expect(sent).toEqual([]);
  });

  it('says when the agent has stopped, and shows it in its conversation', () => {
    const { bridge, sent, notices, transcript } = targeted(false);
    bridge.emit('transcript', 'run the tests', 3, false);
    expect(sent).toEqual([]);
    expect(bridge.said).toEqual([[LINES.notRunning('billing'), 3]]);
    expect(notices).toEqual([['billing', LINES.notRunning('billing')]]);
    expect(transcript).toEqual([]);
  });

  it('with the target cleared, turns go to the orchestrator again', () => {
    const { bridge, sent, orchestrator, target, transcript } = targeted();
    target.project = undefined;
    bridge.emit('transcript', 'what is billing doing', 3, false);
    expect(sent).toEqual([]);
    expect(orchestrator.sent).toEqual(['what is billing doing']);
    expect(transcript).toEqual([['you', 'what is billing doing']]);
  });

  it('talking still interrupts a busy orchestrator', () => {
    const { bridge, orchestrator } = targeted();
    orchestrator.busy = true;
    bridge.emit('user-speaking', 3, false);
    expect(orchestrator.interrupts).toBe(1);
  });
});

// --- Test engineer, Phase 5: the typed path to a targeted agent ---------------

describe('Conversation, Phase 5 test engineer: typing to a targeted agent', () => {
  function typedTo(running: boolean, echo = false) {
    const orchestrator = new FakeOrchestrator();
    const bridge = new FakeBridge();
    bridge.latestEpoch = 7;
    const sent: string[] = [];
    const other: string[] = [];
    const transcript: [string, string][] = [];
    const conversation = new Conversation(
      orchestrator,
      bridge,
      (s, t) => transcript.push([s, t]),
      {
        handle: () => false,
        spokeOther: (text?: string) => void other.push(text ?? ''),
        isEcho: () => echo,
      },
      {
        current: () => 'billing',
        send: (p, text) =>
          running ? (sent.push(text), true) : LINES.notRunning(p),
      },
    );
    return { conversation, orchestrator, bridge, sent, other, transcript };
  }

  it('says the agent has stopped, at the latest epoch', () => {
    const { conversation, orchestrator, bridge, sent } = typedTo(false);
    conversation.typed('add a test');
    expect(sent).toEqual([]);
    expect(orchestrator.sent).toEqual([]);
    expect(bridge.said).toEqual([[LINES.notRunning('billing'), 7]]);
  });

  it('typing has no echo check: what the user typed is theirs', () => {
    const { conversation, sent, bridge } = typedTo(true, true);
    conversation.typed('billing is done');
    expect(sent).toEqual(['billing is done']);
    expect(bridge.said).toEqual([]);
  });

  it('a message to the agent counts as something else said (no bare yes after it)', () => {
    const { conversation, other } = typedTo(true);
    conversation.typed('run the tests');
    expect(other).toEqual(['']);
  });

  it("typed words for the agent stay out of Home's transcript, delivered or not", () => {
    const delivered = typedTo(true);
    delivered.conversation.typed('run the tests');
    expect(delivered.transcript).toEqual([]);
    const stopped = typedTo(false);
    stopped.conversation.typed('run the tests');
    expect(stopped.transcript).toEqual([]);
  });
});

describe('Conversation: a slash command typed in the chat box', () => {
  function wired(target: string | undefined, result: true | string = true) {
    const orchestrator = Object.assign(new FakeOrchestrator(), {
      commands: [] as string[],
      command(name: string, args: string) {
        this.commands.push(`${name}|${args}`);
      },
    });
    const bridge = new FakeBridge();
    const transcript: [string, string][] = [];
    const notices: [string, string | undefined][] = [];
    const ran: string[] = [];
    const sent: string[] = [];
    let turns = 0;
    let cleared = 0;
    const conversation = new Conversation(
      orchestrator,
      bridge,
      (s, t) => transcript.push([s, t]),
      {
        handle: () => false,
        spokeOther: () => {},
        userTurn: () => void turns++,
      },
      {
        current: () => target,
        send: (_p, text) => (sent.push(text), true),
        command: (name, args) => (ran.push(`${name}|${args}`), result),
        notice: (name, text) => void notices.push([name, text]),
      },
      undefined,
      { answer: () => undefined, clear: () => void cleared++ },
    );
    return {
      conversation,
      orchestrator,
      bridge,
      transcript,
      notices,
      ran,
      sent,
      turns: () => turns,
      cleared: () => cleared,
    };
  }

  it("runs it in the picked agent, as the user's own turn, and says nothing", () => {
    const w = wired('billing');
    w.conversation.command('compact', 'keep the plan');
    expect(w.ran).toEqual(['compact|keep the plan']);
    expect(w.sent).toEqual([]);
    expect(w.orchestrator.commands).toEqual([]);
    expect(w.notices).toEqual([['billing', undefined]]);
    expect(w.turns()).toBe(1);
    expect(w.cleared()).toBe(1);
    expect(w.bridge.said).toEqual([]);
    expect(w.transcript).toEqual([]);
  });

  it("shows why it didn't run in the agent's thread", () => {
    const w = wired('billing', 'Whirly is still working.');
    w.conversation.command('compact', '');
    expect(w.notices).toEqual([['billing', 'Whirly is still working.']]);
    expect(w.bridge.said).toEqual([]);
  });

  it('at Home, runs it in the orchestrator and shows it in the transcript', () => {
    const w = wired(undefined);
    w.conversation.command('compact', 'keep the projects');
    expect(w.orchestrator.commands).toEqual(['compact|keep the projects']);
    expect(w.orchestrator.sent).toEqual([]);
    expect(w.transcript).toEqual([['you', '/compact keep the projects']]);
    expect(w.turns()).toBe(1);
  });

  it('typed text that looks like a command still goes as text', () => {
    const w = wired('billing');
    w.conversation.typed('/compact');
    expect(w.sent).toEqual(['/compact']);
    expect(w.ran).toEqual([]);
  });
});

// The agent you're talking to answers you out loud. Its words are its own
// (or a web page's): an answer that ends in "allow billing" must approve
// nothing when it comes back through the microphone, whole or any tail of
// it, as a turn of its own without the overlap flag.
describe("Conversation: the agent's spoken answer coming back", () => {
  function wired(target: string) {
    const orchestrator = new FakeOrchestrator();
    const bridge = new FakeBridge();
    bridge.latestEpoch = 10;
    const { queryFn, sessions } = fakeQuery();
    const manager = new AgentManager(queryFn);
    const commands: Commands = new Commands(
      manager,
      {
        say: (text, options) => {
          bridge.say(text, bridge.latestEpoch);
          if (options?.id) commands.spoken(options.id, bridge.latestEpoch);
          return true;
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
    new Conversation(orchestrator, bridge, () => {}, commands, {
      current: () => target,
      send: () => true,
    });
    manager.start('billing', '/dev/billing', 'task');
    const ask = () =>
      sessions[0].options.canUseTool!('Bash', { command: 'npm install' }, {
        signal: new AbortController().signal,
        toolUseID: 't',
      } as never);
    const speak = (text: string) => {
      bridge.latestEpoch++;
      bridge.emit('transcript', text, bridge.latestEpoch, false);
    };
    return { bridge, manager, ask, speak, commands };
  }

  it.each(['allow-billing', 'allow', 'billing'])(
    'talking to %s, its answer coming back approves nothing',
    (target) => {
      const { manager, ask, speak, commands } = wired(target);
      void ask(); // billing's prompt, heard
      speak('run the tests'); // to the target, which says nothing back
      // The agent's answer, read out (as main does when it finishes).
      const answer = `The tests pass. To let me install the package, just say allow billing. ${MORE_OFFER}`;
      commands.notify(answer, undefined, { log: false });
      const words = answer.split(' ');
      for (let i = 0; i < words.length; i++) {
        speak(words.slice(i).join(' ')); // coming back, unflagged
        expect(manager.get('billing')!.approvals).toHaveLength(1);
      }
    },
  );
});

describe('Conversation, Phase 5 round 1', () => {
  it('the failure line waits like an announcement instead of talking over the user', () => {
    const orchestrator = new FakeOrchestrator();
    const calls: unknown[][] = [];
    const bridge = Object.assign(new EventEmitter(), {
      latestEpoch: 5,
      say: (...args: unknown[]) => void calls.push(args),
    });
    new Conversation(orchestrator, bridge, () => {});
    orchestrator.emit('failure', 'The orchestrator failed: boom');
    expect(calls).toEqual([[FAILURE_LINE, 5, { announce: true }]]);
  });
});

describe('Conversation, dictation', () => {
  it('sends what the user says to the chat box while dictating, never as a turn', () => {
    const orchestrator = new FakeOrchestrator();
    const bridge = new FakeBridge();
    const transcript: string[] = [];
    const dictated: string[] = [];
    let dictating = true;
    new Conversation(
      orchestrator,
      bridge,
      (_s, t) => transcript.push(t),
      undefined,
      undefined,
      { active: () => dictating, text: (t) => dictated.push(t) },
    );
    bridge.emit('transcript', 'start an agent in billing', 1, false);
    expect(dictated).toEqual(['start an agent in billing']);
    expect(orchestrator.sent).toEqual([]);
    expect(transcript).toEqual([]);

    // Dictation off: spoken turns go to the orchestrator again.
    dictating = false;
    bridge.emit('transcript', 'what is billing doing?', 2, false);
    expect(orchestrator.sent).toEqual(['what is billing doing?']);
    expect(dictated).toHaveLength(1);
  });
});

describe('Conversation: "Do you want more details?" after a summary', () => {
  function talking() {
    const orchestrator = new FakeOrchestrator();
    const bridge = new FakeBridge();
    const sent: string[] = [];
    const details = new SpokenDetails();
    const conversation = new Conversation(
      orchestrator,
      bridge,
      () => {},
      { handle: () => false, spokeOther: () => {}, isEcho: () => false },
      { current: () => 'billing', send: (_p, text) => (sent.push(text), true) },
      undefined,
      details,
    );
    return { conversation, bridge, sent, details };
  }

  it('reads the next part on a yes, instead of sending "yes" to the agent', () => {
    const { bridge, sent, details } = talking();
    details.offer('billing', ['Part one.', 'Part two.']);
    bridge.emit('transcript', 'Yes please.', 4, false);
    expect(sent).toEqual([]);
    expect(bridge.said).toEqual([['Part one. Want more?', 4]]);
    bridge.emit('transcript', 'sure', 5, false);
    expect(bridge.said.at(-1)).toEqual(['Part two.', 5]);
    // All read: a later yes is for the agent again.
    bridge.emit('transcript', 'yes', 6, false);
    expect(sent).toEqual(['yes']);
  });

  it('stops on a no, and sends anything else to the agent as usual', () => {
    const { bridge, sent, details } = talking();
    details.offer('billing', ['Part one.']);
    bridge.emit('transcript', 'No thanks', 4, false);
    expect(bridge.said).toEqual([['Okay.', 4]]);
    details.offer('billing', ['Part one.']);
    bridge.emit('transcript', 'Now run the tests', 5, false);
    expect(sent).toEqual(['Now run the tests']);
  });

  it('typing moves on: the offer lapses', () => {
    const { conversation, bridge, sent, details } = talking();
    details.offer('billing', ['Part one.']);
    conversation.typed('fix it');
    bridge.emit('transcript', 'yes', 4, false);
    expect(sent).toEqual(['fix it', 'yes']);
  });
});
