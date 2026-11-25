// Routes the conversation: what the user types or says goes to the
// orchestrator, unless it is an approval answer or a mode command, which main
// handles itself (commands.ts), or the user picked a project or agent, which
// sends it there instead; the orchestrator's reply sentences go to the voice
// process to be spoken; and when the user starts talking over a reply, the
// reply is interrupted.
//
// Home's transcript is Home's conversation: words for a picked project or
// agent go only to that agent's conversation (it logs them itself), and a
// message that couldn't be delivered is shown there too, not at Home.
import type { EventEmitter } from 'node:events';
import type { TranscriptEntry } from '../shared/types';
import type { Turn } from './commands';
import { LINES } from './permissions';
import { commandLine } from './sdk';

export type OrchestratorLike = EventEmitter & {
  send(text: string): void;
  interrupt(): Promise<void>;
  isBusy(): boolean;
  // The turn being answered: the user's, or a lead's report.
  currentTurn?(): 'user' | 'report' | undefined;
  // A new number for each turn answered.
  turnNumber?(): number;
  // Run a slash command the user typed at Home; throws why it can't.
  command?(name: string, args: string): void;
};

export type BridgeLike = EventEmitter & {
  latestEpoch: number;
  say(
    text: string,
    epoch: number,
    options?: { announce?: boolean },
  ): boolean | void;
};

export type CommandsLike = {
  handle(text: string, turn: Turn): boolean;
  spokeOther(text?: string): void;
  userSpeaking?(epoch: number, interrupted: boolean): void;
  isEcho?(text: string): boolean;
  userTurn?(): void;
};

// The project or agent the user is talking to (picked in the sidebar or on
// a card), if any.
export type TargetLike = {
  // Its name, for the spoken replies; undefined: Home (the orchestrator).
  current(): string | undefined;
  // Send the user's own words to it. Returns true, or the line to say
  // instead (it stopped, or a new agent couldn't start).
  send(name: string, text: string): true | string;
  // Run a slash command the user typed in its running agent. Returns true,
  // or the line to show instead.
  command?(name: string, args: string): true | string;
  // Show a line in its conversation (why a message wasn't delivered), or
  // clear it (undefined).
  notice?(name: string, text: string | undefined): void;
};

export type AddTranscript = (
  speaker: TranscriptEntry['speaker'],
  text: string,
  via?: TranscriptEntry['via'],
) => void;

export const FAILURE_LINE =
  "Sorry, that didn't work. The details are on the screen.";

export class Conversation {
  // The user turn the current reply answers. The voice process only speaks
  // replies to its latest turn, so a reply the user talked over goes quiet.
  private replyEpoch = 0;
  // The report turn the user talked over: the rest of it isn't said.
  private cutReport?: number;
  private cleanups: (() => void)[] = [];

  constructor(
    private orchestrator: OrchestratorLike,
    private bridge: BridgeLike,
    private addTranscript: AddTranscript,
    private commands?: CommandsLike,
    private target?: TargetLike,
    // While the user dictates, what they say goes to the chat box for them
    // to edit and send, and is never handled as a spoken turn.
    private dictation?: { active(): boolean; text(text: string): void },
    // "Do you want more details?" after a long answer was summarized aloud
    // (spokenDetails.ts): the next spoken turn to that agent may answer it.
    private details?: {
      answer(target: string, text: string): string | undefined;
      clear(): void;
    },
  ) {
    const onTranscript = (text: string, epoch: number, overlap?: boolean) => {
      if (this.dictation?.active()) return this.dictation.text(text);
      this.spoken(text, epoch, overlap !== false);
    };
    const onUserSpeaking = (epoch: number, interrupted: boolean) => {
      this.commands?.userSpeaking?.(epoch, interrupted);
      this.userSpeaking(interrupted);
    };
    const onSentence = (sentence: string) => {
      this.commands?.spokeOther(sentence);
      // What a lead reported comes to the user unasked: like an
      // announcement, it waits while they talk and is said at their next
      // pause, instead of being dropped as a reply to an older turn. Once
      // they talk over it, the rest of it is dropped (it's on the screen).
      if (this.orchestrator.currentTurn?.() === 'report') {
        if (this.reportCut()) return;
        bridge.say(sentence, this.bridge.latestEpoch, { announce: true });
      } else bridge.say(sentence, this.replyEpoch);
    };
    // Someone talking to the app may not be looking at it. A failure can
    // come at any time, so it waits like an announcement while the user is
    // talking instead of starting over them.
    const onFailure = () => {
      this.commands?.spokeOther(FAILURE_LINE);
      bridge.say(FAILURE_LINE, this.bridge.latestEpoch, { announce: true });
    };

    bridge.on('transcript', onTranscript);
    bridge.on('user-speaking', onUserSpeaking);
    orchestrator.on('sentence', onSentence);
    orchestrator.on('failure', onFailure);
    this.cleanups.push(
      () => bridge.off('transcript', onTranscript),
      () => bridge.off('user-speaking', onUserSpeaking),
      () => orchestrator.off('sentence', onSentence),
      () => orchestrator.off('failure', onFailure),
    );
  }

  dispose(): void {
    for (const cleanup of this.cleanups.splice(0)) cleanup();
  }

  typed(text: string): void {
    const target = this.target?.current();
    // Typing moves on: an offer of more details lapses.
    this.details?.clear();
    if (!target) this.addTranscript('you', text);
    if (this.commands?.handle(text, { overlap: false })) return;
    if (target) return this.toAgent(target, text, this.bridge.latestEpoch);
    this.replyEpoch = this.bridge.latestEpoch;
    this.orchestrator.send(text);
  }

  // A slash command the user typed in the chat box: the only way one runs
  // (whatever else is typed or said goes as plain text). It's the user's
  // own turn: an offer of more details lapses, and a bare yes after it no
  // longer answers an older prompt. Nothing is spoken: they typed it. At
  // Home, throws why it can't run.
  command(name: string, args: string): void {
    const target = this.target?.current();
    this.details?.clear();
    this.commands?.userTurn?.();
    if (target) {
      const sent =
        this.target!.command?.(name, args) ?? 'Commands are not available.';
      this.target!.notice?.(target, sent === true ? undefined : sent);
      return;
    }
    this.addTranscript('you', commandLine(name, args));
    if (!this.orchestrator.command)
      throw new Error('Commands are not available.');
    this.orchestrator.command(name, args);
  }

  // A finished spoken turn. It is the user's own words, like typing.
  private spoken(text: string, epoch: number, overlap: boolean): void {
    const target = this.target?.current();
    if (!target) this.addTranscript('you', text, 'voice');
    if (this.commands?.handle(text, { epoch, overlap })) return;
    if (target) {
      // The app's own voice coming back is never sent to an agent as the
      // user's words. The voice process already drops a turn that is a run
      // of the line playing; this catches one that is how a recent line
      // ended. Talking over the app is otherwise the user's to do (to stop
      // a long or wrong answer): it goes, as at Home. Answers and mode
      // commands said over the app are still held back (commands.ts).
      if (this.commands?.isEcho?.(text))
        return this.notDelivered(target, LINES.overlap, epoch);
      // "Yes" or "no" to "Do you want more details?": the app answers;
      // anything else is for the agent.
      const more = this.details?.answer(target, text);
      if (more) return this.speak(more, epoch);
      return this.toAgent(target, text, epoch);
    }
    this.details?.clear();
    this.replyEpoch = epoch;
    this.orchestrator.send(text);
  }

  // Talking to an agent is a conversation with it: the message just goes,
  // and its answer is what the user hears next (main reads it out). It
  // still counts as something else said, so a bare "yes" after it doesn't
  // answer an older approval prompt.
  private toAgent(name: string, text: string, epoch: number): void {
    const sent = this.target!.send(name, text);
    if (sent !== true) return this.notDelivered(name, sent, epoch);
    this.target!.notice?.(name, undefined);
    this.commands?.spokeOther();
  }

  // Why the user's words didn't reach `name`: said, and shown in its
  // conversation, where the user is looking.
  private notDelivered(name: string, line: string, epoch: number): void {
    this.target!.notice?.(name, line);
    this.speak(line, epoch);
  }

  // A fixed line in reply to the user's turn `epoch`.
  private speak(line: string, epoch: number): void {
    this.commands?.spokeOther(line);
    this.bridge.say(line, epoch);
  }

  // The user started talking. If a reply is still being written, stop it.
  // If one was being spoken (interrupted), the voice process already cut it
  // off and drops the rest.
  private userSpeaking(interrupted: boolean): void {
    if (this.orchestrator.currentTurn?.() === 'report') {
      // A report still being written waits for the user's pause: they
      // haven't heard any of it. One they talk over while it's being said
      // stops, like any reply (all of it is on the screen).
      if (!interrupted || this.reportCut()) return;
      this.cutReport = this.orchestrator.turnNumber?.();
      void this.orchestrator.interrupt();
      this.addTranscript('system', 'Reply interrupted.');
      return;
    }
    const busy = this.orchestrator.isBusy();
    if (busy) void this.orchestrator.interrupt();
    if (busy || interrupted) this.addTranscript('system', 'Reply interrupted.');
  }

  // True while the report turn being answered is one the user cut off.
  private reportCut(): boolean {
    return (
      this.cutReport !== undefined &&
      this.cutReport === this.orchestrator.turnNumber?.()
    );
  }
}
