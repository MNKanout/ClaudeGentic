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
    options?: { announce?: boolean; id?: string },
  ): boolean | void;
  // Drop the held lines with these ids (they must not be said late).
  unsay?(ids: string[]): void;
};

export type CommandsLike = {
  handle(text: string, turn: Turn): boolean;
  spokeOther(text?: string): void;
  userSpeaking?(epoch: number, interrupted: boolean): void;
  isEcho?(text: string): boolean;
  // Said over the app, the turn may be its own words coming back.
  mayBeEcho?(text: string): boolean;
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

// How many report turns' line ids are kept.
const MAX_REPORTS = 10;

export const FAILURE_LINE =
  "Sorry, that didn't work. The details are on the screen.";

export class Conversation {
  // The user turn the current reply answers. The voice process only speaks
  // replies to its latest turn, so a reply the user talked over goes quiet.
  private replyEpoch = 0;
  // The ids of the lines each recent report turn was read out in, by turn
  // number, and whether the user talked over it (the rest isn't said).
  private reports = new Map<number, { ids: string[]; cut: boolean }>();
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
    const onUserSpeaking = (
      epoch: number,
      interrupted: boolean,
      playing?: string,
    ) => {
      this.commands?.userSpeaking?.(epoch, interrupted);
      this.userSpeaking(interrupted, playing);
    };
    const onSentence = (sentence: string) => {
      this.commands?.spokeOther(sentence);
      // What a lead reported comes to the user unasked: like an
      // announcement, it waits while they talk and is said at their next
      // pause, instead of being dropped as a reply to an older turn. Once
      // they talk over it, the rest of it is dropped (it's on the screen).
      if (this.orchestrator.currentTurn?.() === 'report') {
        // Each line has an id: talking over one stops the rest (cutReport).
        const turn = this.orchestrator.turnNumber?.() ?? 0;
        const lines = this.reportTurn(turn);
        if (lines.cut) return;
        const id = `report-${turn}-${lines.ids.length + 1}`;
        lines.ids.push(id);
        bridge.say(sentence, this.bridge.latestEpoch, { announce: true, id });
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
    // The app's own voice coming back is never passed on as the user's
    // words. The voice process drops a turn that is a run of the line
    // playing, except a bare yes or no; over the app, that and a run of
    // anything said lately are held back here too. Talking over the app is
    // otherwise the user's to do (to stop a long or wrong answer): their
    // words go. Answers and looser modes said over it never count
    // (commands.ts).
    const echo = overlap && this.commands?.mayBeEcho?.(text);
    if (target) {
      if (echo || this.commands?.isEcho?.(text))
        return this.notDelivered(target, LINES.overlap, epoch);
      // "Yes" or "no" to "Do you want more details?": the app answers;
      // anything else is for the agent.
      const more = this.details?.answer(target, text);
      if (more) return this.speak(more, epoch);
      return this.toAgent(target, text, epoch);
    }
    this.details?.clear();
    if (echo) {
      this.addTranscript('system', LINES.overlap);
      return this.speak(LINES.overlap, epoch);
    }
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
  // off and drops the rest. `playing`: the id of the line they talked over.
  private userSpeaking(interrupted: boolean, playing?: string): void {
    const cut = this.cutReport(playing);
    // A report still being written waits for the user's pause: they haven't
    // heard any of it (unless it's the one just cut).
    if (this.orchestrator.currentTurn?.() === 'report') return;
    const busy = this.orchestrator.isBusy();
    if (busy) void this.orchestrator.interrupt();
    if (!cut && (busy || interrupted))
      this.addTranscript('system', 'Reply interrupted.');
  }

  // The lines kept for report turn `turn` (made on first use). Only the
  // last few turns are kept: an older one has long been said.
  private reportTurn(turn: number): { ids: string[]; cut: boolean } {
    let lines = this.reports.get(turn);
    if (!lines) {
      lines = { ids: [], cut: false };
      this.reports.set(turn, lines);
      for (const old of this.reports.keys())
        if (this.reports.size > MAX_REPORTS) this.reports.delete(old);
    }
    return lines;
  }

  // The user talked over line `playing`. If it is a report's, that report
  // stops, like any reply: its lines the voice process still holds are
  // dropped, its turn is interrupted if it's still being written, and what
  // it still writes isn't said (the lead's card still has the report).
  // True if a report was cut.
  private cutReport(playing: string | undefined): boolean {
    const match = playing && /^report-(\d+)-\d+$/.exec(playing);
    if (!match) return false;
    const turn = Number(match[1]);
    const lines = this.reports.get(turn);
    if (!lines || lines.cut) return false;
    lines.cut = true;
    this.bridge.unsay?.(lines.ids);
    if (
      this.orchestrator.currentTurn?.() === 'report' &&
      this.orchestrator.turnNumber?.() === turn
    )
      void this.orchestrator.interrupt();
    this.addTranscript('system', 'Reply interrupted.');
    return true;
  }
}
