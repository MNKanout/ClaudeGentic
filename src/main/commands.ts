// Approvals and mode changes by voice (or typed), handled here in main from
// fixed phrases. They never go through the orchestrator: no model, and no
// text an agent wrote, can approve a request or change a mode. Only what the
// user said or typed can.
//
// A bare "yes" or "no" answers only the approval whose prompt the app spoke
// last, and only in the user's very next turn (within a minute, with nothing
// else spoken since). "allow <project>" or "deny <project>" always works.
//
// A turn that began while the app was speaking, or just after, may be the
// app's own voice coming back through the microphone. Such a turn can still
// say no or tighten a mode, but it cannot allow anything or loosen a mode.
import type {
  AgentView,
  ApprovalView,
  Mode,
  ModeSource,
} from '../shared/types';
import type { ModeChange } from './agentManager';
import {
  ALL,
  LINES,
  type Answer,
  type ModeCommand,
  approvalPrompt,
  isLooser,
  normalise,
  parseAnswer,
  parseModeCommand,
} from './permissions';

export type ManagerLike = {
  list(): AgentView[];
  getGlobalMode(): Mode;
  modeOf(project: string): { mode: Mode; source: ModeSource };
  setAgentMode(project: string, mode: Mode | undefined, how: ModeChange): void;
  setGlobalMode(mode: Mode): void;
  answer(project: string, id: string, allow: boolean): boolean;
};

export type Speech = {
  // Speak a line now; false if the voice process isn't connected.
  say(text: string): boolean;
  // The epoch (count of the user's spoken turns) right now.
  epoch(): number;
};

// epoch: the spoken turn's epoch; undefined for typed text.
// overlap: the turn began while the app was speaking or just after.
export type Turn = { epoch?: number; overlap: boolean };

// How long a bare yes or no stays bound to the prompt spoken last.
export const BIND_MS = 60_000;
// How long the app's own words count as possibly coming back as echo.
export const ECHO_MS = 10_000;

type Prompt = { project: string; id: string; epoch: number; time: number };

export class Commands {
  private lastPrompt?: Prompt;
  // Per project, the request whose prompt was spoken last: what the user
  // means by "allow <project>".
  private heard = new Map<string, string>();
  // The user's turn count when each request's prompt was spoken.
  private spokenAt = new Map<string, number>();
  // What the app said lately, to catch its own words coming back.
  private recent: { words: string; time: number }[] = [];

  constructor(
    private manager: ManagerLike,
    private speech: Speech,
    // Adds a line to the transcript.
    private note: (text: string) => void,
    private now: () => number = Date.now,
  ) {}

  // Speak an approval request: a bare yes or no in the next turn answers it.
  announce(project: string, approval: ApprovalView): void {
    const text = approvalPrompt(project, approval.action);
    this.note(text);
    this.lastPrompt = undefined;
    const spoken = this.speak(text);
    if (spoken) {
      this.heard.set(project, approval.id);
      this.spokenAt.set(approval.id, this.speech.epoch());
    }
    this.bind(project, approval.id, spoken);
  }

  // The app said something else: a bare yes or no no longer answers the
  // last prompt (it might answer a question the orchestrator just asked).
  spokeOther(text?: string): void {
    this.lastPrompt = undefined;
    if (text) this.remember(text);
  }

  // The voice channel dropped: prompts sent lately may never have played,
  // so none of them can be answered by voice now (the card still works).
  voiceLost(): void {
    this.lastPrompt = undefined;
    this.heard.clear();
    this.spokenAt.clear();
  }

  // Handle the turn if it is an answer or a mode command. Returns false if
  // it is neither, and it should go to the orchestrator.
  handle(text: string, given: Turn): boolean {
    // The app's own words coming back count like talking over it.
    const turn =
      given.epoch !== undefined && this.isEcho(text)
        ? { ...given, overlap: true }
        : given;
    const agents = this.manager.list().map((agent) => agent.project);
    const answer = parseAnswer(text, agents);
    if (answer) return this.onAnswer(answer, turn);
    const command = parseModeCommand(text, agents);
    if (command) {
      this.onMode(command, turn);
      return true;
    }
    // A turn for the orchestrator (typed ones too) uses up the next turn.
    this.lastPrompt = undefined;
    return false;
  }

  private onAnswer(answer: Answer, turn: Turn): boolean {
    let project: string;
    let approval: ApprovalView | undefined;
    if (answer.project) {
      project = answer.project;
      const waiting = this.waiting(project);
      if (!waiting.length) {
        this.reply(LINES.nothingWaiting(project));
        return true;
      }
      // Spoken: only a request whose prompt played before this turn began
      // (the one heard last, else the oldest). Typed: the user can see the
      // card, so the one heard last, else the oldest.
      const candidates =
        turn.epoch === undefined
          ? waiting
          : waiting.filter(
              (a) => (this.spokenAt.get(a.id) ?? Infinity) < turn.epoch!,
            );
      approval =
        candidates.find((a) => a.id === this.heard.get(project)) ??
        candidates[0];
      if (!approval) {
        this.reply(LINES.answerOnCard(project));
        return true;
      }
    } else {
      const bound = this.boundPrompt(turn);
      if (!bound) {
        if (!this.manager.list().some((agent) => agent.approvals.length))
          return false; // a plain yes or no, for the orchestrator
        this.reply(LINES.whichAgent);
        return true;
      }
      project = bound.project;
      approval = this.waiting(project).find((a) => a.id === bound.id)!;
    }
    if (answer.allow && turn.overlap) {
      // Ask again in full, so the next answer is to a prompt the user heard
      // (a bare yes in the next turn answers it).
      this.reply(LINES.overlap);
      this.announce(project, approval);
      return true;
    }
    this.manager.answer(project, approval.id, answer.allow);
    // Say what was answered: "allow billing" takes billing's oldest request,
    // which may not be the one the user last heard.
    this.reply(
      answer.allow
        ? LINES.allowed(project, approval.action)
        : LINES.denied(project, approval.action),
    );
    return true;
  }

  private onMode(command: ModeCommand, turn: Turn): void {
    const { target, mode } = command;
    if (mode === 'bypass') return this.reply(LINES.noBypass);
    if (target === undefined) return this.reply(LINES.unknownAgent);
    const current =
      target === ALL
        ? this.manager.getGlobalMode()
        : this.manager.modeOf(target).mode;
    if (turn.overlap && isLooser(mode, current))
      return this.reply(LINES.overlap);
    if (target === ALL) {
      this.manager.setGlobalMode(mode);
      this.reply(LINES.globalSet(mode));
    } else {
      this.manager.setAgentMode(target, mode, 'voice');
      this.reply(LINES.modeSet(target, mode));
    }
  }

  private waiting(project: string): ApprovalView[] {
    return (
      this.manager.list().find((agent) => agent.project === project)
        ?.approvals ?? []
    );
  }

  // The prompt a bare yes or no in this turn answers, if any: the last one
  // spoken, still waiting, recent, with nothing else said since, and this
  // is the user's first turn after it.
  private boundPrompt(turn: Turn): Prompt | undefined {
    const prompt = this.lastPrompt;
    if (!prompt || this.now() - prompt.time > BIND_MS) return undefined;
    if (!this.waiting(prompt.project).some((a) => a.id === prompt.id))
      return undefined;
    const next =
      turn.epoch === undefined
        ? this.speech.epoch() === prompt.epoch
        : turn.epoch === prompt.epoch + 1;
    return next ? prompt : undefined;
  }

  private bind(project: string, id: string, spoken: boolean): void {
    if (!spoken) return;
    this.lastPrompt = {
      project,
      id,
      epoch: this.speech.epoch(),
      time: this.now(),
    };
  }

  private reply(text: string): void {
    this.note(text);
    this.lastPrompt = undefined;
    this.speak(text);
  }

  private speak(text: string): boolean {
    this.remember(text);
    return this.speech.say(text);
  }

  private remember(text: string): void {
    const time = this.now();
    this.recent = this.recent.filter((r) => time - r.time < ECHO_MS);
    this.recent.push({ words: normalise(text), time });
  }

  // True if the turn is exactly how something the app said lately ended:
  // it may be the app's own voice ("…just say allow billing.").
  private isEcho(text: string): boolean {
    const words = normalise(text);
    const time = this.now();
    return (
      words.length > 0 &&
      this.recent.some(
        (r) =>
          time - r.time < ECHO_MS &&
          (r.words === words || r.words.endsWith(` ${words}`)),
      )
    );
  }
}
