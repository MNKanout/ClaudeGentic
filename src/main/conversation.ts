// Routes the conversation: what the user types or says goes to the
// orchestrator, unless it is an approval answer or a mode command, which main
// handles itself (commands.ts); the orchestrator's reply sentences go to the
// voice process to be spoken; and when the user starts talking over a reply,
// the reply is interrupted.
import type { EventEmitter } from 'node:events';
import type { TranscriptEntry } from '../shared/types';
import type { Turn } from './commands';

export type OrchestratorLike = EventEmitter & {
  send(text: string): void;
  interrupt(): Promise<void>;
  isBusy(): boolean;
};

export type BridgeLike = EventEmitter & {
  latestEpoch: number;
  say(text: string, epoch: number): boolean | void;
};

export type CommandsLike = {
  handle(text: string, turn: Turn): boolean;
  spokeOther(text?: string): void;
  userSpeaking?(epoch: number, interrupted: boolean): void;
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

  constructor(
    private orchestrator: OrchestratorLike,
    private bridge: BridgeLike,
    private addTranscript: AddTranscript,
    private commands?: CommandsLike,
  ) {
    bridge.on('transcript', (text: string, epoch: number, overlap?: boolean) =>
      this.spoken(text, epoch, overlap !== false),
    );
    bridge.on('user-speaking', (epoch: number, interrupted: boolean) => {
      this.commands?.userSpeaking?.(epoch, interrupted);
      this.userSpeaking(interrupted);
    });
    orchestrator.on('sentence', (sentence: string) => {
      this.commands?.spokeOther(sentence);
      bridge.say(sentence, this.replyEpoch);
    });
    // Someone talking to the app may not be looking at it.
    orchestrator.on('failure', () => {
      this.commands?.spokeOther(FAILURE_LINE);
      bridge.say(FAILURE_LINE, this.bridge.latestEpoch);
    });
  }

  typed(text: string): void {
    this.addTranscript('you', text);
    if (this.commands?.handle(text, { overlap: false })) return;
    this.replyEpoch = this.bridge.latestEpoch;
    this.orchestrator.send(text);
  }

  // A finished spoken turn. It is the user's own words, like typing.
  private spoken(text: string, epoch: number, overlap: boolean): void {
    this.addTranscript('you', text, 'voice');
    if (this.commands?.handle(text, { epoch, overlap })) return;
    this.replyEpoch = epoch;
    this.orchestrator.send(text);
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
