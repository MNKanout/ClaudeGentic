// Routes the conversation: what the user types or says goes to the
// orchestrator, unless it is an approval answer or a mode command, which main
// handles itself (commands.ts), or the user clicked an agent's card, which
// sends it to that agent instead; the orchestrator's reply sentences go to
// the voice process to be spoken; and when the user starts talking over a
// reply, the reply is interrupted.
import type { EventEmitter } from 'node:events';
import type { TranscriptEntry } from '../shared/types';
import type { Turn } from './commands';
import { LINES } from './permissions';

export type OrchestratorLike = EventEmitter & {
  send(text: string): void;
  interrupt(): Promise<void>;
  isBusy(): boolean;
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
};

// The project or agent the user is talking to (picked in the sidebar or on
// a card), if any.
export type TargetLike = {
  // Its name, for the spoken replies; undefined: Home (the orchestrator).
  current(): string | undefined;
  // Send the user's own words to it. Returns true, or the line to say
  // instead (it stopped, or a new agent couldn't start).
  send(name: string, text: string): true | string;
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
      bridge.say(sentence, this.replyEpoch);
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
    this.addTranscript('you', text);
    if (this.commands?.handle(text, { overlap: false })) return;
    const target = this.target?.current();
    if (target) return this.toAgent(target, text, this.bridge.latestEpoch);
    this.replyEpoch = this.bridge.latestEpoch;
    this.orchestrator.send(text);
  }

  // A finished spoken turn. It is the user's own words, like typing.
  private spoken(text: string, epoch: number, overlap: boolean): void {
    this.addTranscript('you', text, 'voice');
    if (this.commands?.handle(text, { epoch, overlap })) return;
    const target = this.target?.current();
    if (target) {
      // A turn that may be the app's own voice coming back is never sent to
      // an agent as the user's words.
      if (overlap || this.commands?.isEcho?.(text))
        return this.say(LINES.overlap, epoch);
      return this.toAgent(target, text, epoch);
    }
    this.replyEpoch = epoch;
    this.orchestrator.send(text);
  }

  private toAgent(name: string, text: string, epoch: number): void {
    const sent = this.target!.send(name, text);
    this.say(sent === true ? LINES.sentTo(name) : sent, epoch);
  }

  // A fixed line in reply to the user's turn `epoch`.
  private say(line: string, epoch: number): void {
    this.addTranscript('system', line);
    this.commands?.spokeOther(line);
    this.bridge.say(line, epoch);
  }

  // The user started talking. If a reply is still being written, stop it.
  // If one was being spoken (interrupted), the voice process already cut it
  // off and drops the rest.
  private userSpeaking(interrupted: boolean): void {
    const busy = this.orchestrator.isBusy();
    if (busy) void this.orchestrator.interrupt();
    if (busy || interrupted) this.addTranscript('system', 'Reply interrupted.');
  }
}
