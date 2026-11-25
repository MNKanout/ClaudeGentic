// Approvals and mode changes by voice (or typed), handled here in main from
// fixed phrases. They never go through the orchestrator: no model, and no
// text an agent wrote, can approve a request or change a mode. Only what the
// user said or typed can.
//
// A bare "yes" or "no" answers only the approval whose prompt the app spoke
// last, and only in the user's very next turn (within a minute, with nothing
// else spoken since). "allow <project>" or "deny <project>" always works.
//
// A prompt counts as spoken only once the voice process reports that it
// handed it to speech: it holds prompts while the user is talking, so one
// sent mid-turn plays (and can be answered) only after that turn.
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
import type { SayOptions } from './voiceBridge';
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
  projectKey,
  spokenName,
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
  // Speak a line; false if the voice process can't speak it. Prompts and
  // announcements wait while the user talks; a line with an id is reported
  // back (spoken()) when it is handed to speech.
  say(text: string, options?: SayOptions): boolean;
  // The epoch (count of the user's spoken turns) right now.
  epoch(): number;
};

// epoch: the spoken turn's epoch; undefined for typed text.
// overlap: the turn began while the app was speaking or just after.
export type Turn = { epoch?: number; overlap: boolean };

export type FastPath = {
  listProjects(): string[];
  hasTarget?: () => boolean;
};

// How long a bare yes or no stays bound to the prompt spoken last.
export const BIND_MS = 60_000;
// How long the app's own words count as possibly coming back as echo.
export const ECHO_MS = 10_000;
// A prompt can't have played in full if the user's next turn began this
// soon after it was sent (it takes seconds to say).
export const PLAY_MS = 1_500;

type Prompt = { project: string; id: string; epoch: number; time: number };
// A prompt sent to the voice process and not yet reported spoken. others:
// how many other lines the app had said when it was sent.
type Sent = { project: string; text: string; others: number };

export class Commands {
  private lastPrompt?: Prompt;
  // Per project, the request whose prompt was spoken last: what the user
  // means by "allow <project>".
  private heard = new Map<string, string>();
  // When each request's prompt was spoken: the user's turn count then, and
  // the time it was sent.
  private spokenAt = new Map<string, { epoch: number; time: number }>();
  // What the app said lately, to catch its own words coming back.
  private recent: { words: string; time: number }[] = [];
  // Prompts waiting to be reported spoken, by request id.
  private sent = new Map<string, Sent>();
  // Counts the other lines the app says (replies, confirmations): one
  // spoken after a prompt was sent means a bare yes no longer answers it.
  private others = 0;

  // Announcements waiting to be reported spoken: their words, by id.
  private notes = new Map<string, string>();
  private noteCount = 0;

  constructor(
    private manager: ManagerLike,
    private speech: Speech,
    // Adds a line to the transcript (tone 'error': something went wrong).
    private note: (text: string, tone?: 'error') => void,
    private now: () => number = Date.now,
    private fastPath?: FastPath,
  ) {}

  // Speak an approval request. Once the voice process reports it spoken,
  // a bare yes or no in the next turn answers it.
  announce(project: string, approval: ApprovalView): void {
    const text = approvalPrompt(project, approval.action);
    this.note(text);
    this.lastPrompt = undefined;
    // Forget requests that no longer wait.
    const waiting = new Set(
      this.manager.list().flatMap((a) => a.approvals.map((v) => v.id)),
    );
    for (const id of this.spokenAt.keys())
      if (!waiting.has(id)) this.spokenAt.delete(id);
    for (const id of this.sent.keys())
      if (!waiting.has(id)) this.sent.delete(id);
    // Before saying it: the report may come back at once.
    this.sent.set(approval.id, { project, text, others: this.others });
    this.remember(text);
    if (!this.speech.say(text, { prompt: true, id: approval.id }))
      this.sent.delete(approval.id);
  }

  // The voice process handed the prompt for request `id` to speech, in the
  // user's turn `epoch`: from now on it counts as heard (unless the user
  // cuts it off, see userSpeaking).
  spoken(id: string, epoch: number): void {
    const note = this.notes.get(id);
    if (note !== undefined) {
      // An announcement held a while: its words count as said from now.
      this.notes.delete(id);
      this.remember(note);
      return;
    }
    const sent = this.sent.get(id);
    if (!sent) return;
    this.sent.delete(id);
    const { project } = sent;
    this.remember(sent.text);
    if (!this.waiting(project).some((a) => a.id === id)) {
      // Answered meanwhile (a click), but it is still being said: a bare
      // yes must not answer the prompt before it instead.
      this.lastPrompt = undefined;
      this.others++;
      return;
    }
    const time = this.now();
    this.heard.set(project, id);
    this.spokenAt.set(id, { epoch, time });
    // A bare yes answers it only if nothing else was said after it.
    if (this.others === sent.others)
      this.lastPrompt = { project, id, epoch, time };
  }

  // A short announcement ("billing is done."). Something else said: a bare
  // yes or no no longer answers the last prompt ("allow <project>" does).
  // log: false says it without a line in Home's transcript (an agent's
  // answer, shown in its own conversation).
  notify(text: string, tone?: 'error', options?: { log?: boolean }): void {
    if (options?.log !== false) this.note(text, tone);
    this.lastPrompt = undefined;
    this.others++;
    this.remember(text);
    const id = `note-${++this.noteCount}`;
    this.notes.set(id, text);
    if (!this.speech.say(text, { announce: true, id })) this.notes.delete(id);
    // Only the latest few can still be waiting to play.
    for (const old of this.notes.keys())
      if (this.notes.size > 20) this.notes.delete(old);
  }

  // A voice session is attached again (after a restart or a reconnect):
  // ask again about requests whose prompt was never heard, since voiceLost
  // forgot them and nothing else will repeat them.
  voiceBack(): void {
    const heard = new Set(this.heard.values());
    for (const agent of this.manager.list())
      for (const approval of agent.approvals)
        if (!heard.has(approval.id) && !this.sent.has(approval.id))
          this.announce(agent.id, approval);
  }

  // The user started a new turn (`epoch`). Prompts sent in the turn before
  // may not have played: cut off when the user talked over the app
  // (interrupted), or sent too late to have been said at all. Those count
  // as not heard: "allow <project>" then asks again instead of approving.
  userSpeaking(epoch: number, interrupted: boolean): void {
    const time = this.now();
    for (const [id, at] of this.spokenAt) {
      if (at.epoch !== epoch - 1) continue;
      if (!interrupted && time - at.time >= PLAY_MS) continue;
      this.spokenAt.delete(id);
      for (const [project, heard] of this.heard)
        if (heard === id) this.heard.delete(project);
      if (this.lastPrompt?.id === id) this.lastPrompt = undefined;
    }
  }

  // The app said something else: a bare yes or no no longer answers the
  // last prompt (it might answer a question the orchestrator just asked).
  spokeOther(text?: string): void {
    this.lastPrompt = undefined;
    this.others++;
    if (text) this.remember(text);
  }

  // The voice channel dropped: prompts sent lately may never have played,
  // so none of them can be answered by voice now (the card still works).
  voiceLost(): void {
    this.lastPrompt = undefined;
    this.heard.clear();
    this.spokenAt.clear();
    this.sent.clear();
    this.notes.clear();
  }

  // Handle the turn if it is an answer, a mode command, or a local fast-path
  // read-only query. Returns false if it should go to the orchestrator.
  handle(text: string, given: Turn): boolean {
    // The app's own words coming back count like talking over it.
    const turn =
      given.epoch !== undefined && this.isEcho(text)
        ? { ...given, overlap: true }
        : given;
    const list = this.manager.list();
    const agents = list.map((agent) => agent.id);
    const answer = parseAnswer(text, agents);
    if (answer) return this.onAnswer(answer, turn);
    // A mode command may name an agent by its made-up name ("Atlas").
    const names = Object.fromEntries(
      list.filter((agent) => agent.name).map((agent) => [agent.name, agent.id]),
    );
    const command = parseModeCommand(text, agents, names);
    if (command) {
      // The orchestrator may give the words to say in the middle of a
      // sentence: heard back from anywhere in a recent line, they count
      // like talking over the app (they can tighten, never loosen).
      const echoed = given.epoch !== undefined && this.saidInside(text);
      this.onMode(command, echoed ? { ...turn, overlap: true } : turn);
      return true;
    }
    if (
      this.fastPath &&
      !this.fastPath.hasTarget?.() &&
      this.tryFastPath(text)
    ) {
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
      // "billing 2" names one agent. "billing" names the project: with one of
      // its agents waiting, that one; with several, nothing is answered until
      // the user says which.
      const named = this.manager.list().find((a) => a.id === answer.project);
      const asked =
        named && named.id !== named.project
          ? [named]
          : this.manager
              .list()
              .filter(
                (a) => a.project === answer.project && a.approvals.length > 0,
              );
      if (asked.length > 1) {
        this.reply(LINES.severalWaiting(asked.map((a) => a.id)));
        return true;
      }
      project = asked[0]?.id ?? answer.project;
      const waiting = this.waiting(project);
      if (!waiting.length) {
        this.reply(LINES.nothingWaiting(project));
        return true;
      }
      // A spoken allow takes only a request whose prompt played before this
      // turn began (the one heard last, else the oldest). Saying no is
      // always safe, and typing is done looking at the card: those take the
      // one heard last, else the oldest.
      const candidates =
        turn.epoch === undefined || !answer.allow
          ? waiting
          : waiting.filter(
              (a) => (this.spokenAt.get(a.id)?.epoch ?? Infinity) < turn.epoch!,
            );
      approval =
        candidates.find((a) => a.id === this.heard.get(project)) ??
        candidates[0];
      if (!approval) {
        // Nothing the user heard: ask about the oldest one in full first,
        // unless its prompt is about to play (held while the user spoke).
        if (!this.sent.has(waiting[0].id)) this.announce(project, waiting[0]);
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
    if (target === ALL) {
      if (turn.overlap && isLooser(mode, this.manager.getGlobalMode())) {
        return this.reply(LINES.overlap);
      }
      this.manager.setGlobalMode(mode);
      this.reply(LINES.globalSet(mode));
      return;
    }

    // "billing 2" and "Atlas" (an agent's name) are one agent; "billing" is
    // every running agent of the project. A stopped agent's mode is not
    // changed. Its helpers follow it (Claude Code switches them too).
    const list = this.manager.list();
    const running = (a: AgentView) =>
      a.status !== 'stopped' && a.status !== 'error';
    const matched = list.find((a) => a.id === target);
    const targets =
      matched && (command.byName || matched.id !== matched.project)
        ? [matched].filter(running).map((a) => a.id)
        : list
            .filter((a) => a.project === target && running(a))
            .map((a) => a.id);
    // Said back the way the user named it.
    const said = command.byName && matched ? matched.name : target;
    if (!targets.length) return this.reply(LINES.stoppedAgent(said));

    if (
      turn.overlap &&
      targets.some((id) => isLooser(mode, this.manager.modeOf(id).mode))
    ) {
      return this.reply(LINES.overlap);
    }
    for (const id of targets) {
      this.manager.setAgentMode(id, mode, 'voice');
    }
    this.reply(LINES.modeSet(said, mode));
  }

  private waiting(id: string): ApprovalView[] {
    return (
      this.manager.list().find((agent) => agent.id === id)?.approvals ?? []
    );
  }

  // Local instant fast-path for simple, unambiguous read-only queries (0 LLM
  // calls). Complex or action-oriented prompts fall through to the orchestrator.
  private tryFastPath(text: string): boolean {
    const raw = text
      .toLowerCase()
      .replace(/[’‘]/g, "'")
      .replace(/[?.!,]+$/g, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (!raw || raw.split(' ').length > 10) return false;
    if (
      /\b(and|then|also|but|if|when|after|before|while|start|run|send|tell|ask|fix|create|build|write|edit|delete|remove|open|stop|restart|switch|allow|deny|approve|reject)\b/.test(
        raw,
      )
    ) {
      return false;
    }
    const cleaned = raw
      .replace(/^(?:please|hey|ok|okay)\s+/, '')
      .replace(/^(?:can you|could you)\s+/, '')
      .replace(/\s+please$/, '')
      .trim();

    if (
      /^(?:(?:list|show|what are|tell me)(?: all| the| my)? projects(?: in(?: the)? workspace)?|what projects(?: do we have| are there| are in(?: the)? workspace| can you see| exist)?|which projects(?: do we have| are there| are in(?: the)? workspace| exist)?|(?:(?:can|do) you )?see(?: the| my)? projects|projects)$/.test(
        cleaned,
      )
    ) {
      const projects = this.fastPath!.listProjects();
      if (projects.length === 0) {
        this.reply('There are no project folders in the workspace.');
      } else {
        const noun = projects.length === 1 ? 'project' : 'projects';
        this.reply(
          `You have ${projects.length} ${noun}: ${projects.map(spokenName).join(', ')}.`,
        );
      }
      return true;
    }

    if (
      /^(?:(?:what is|what's) )?status$|^status(?: of| for)? (?:everything|all|all agents)$|^(?:get|show|check|give me)(?: the)?(?: agent| agents)? status$|^(?:what is|what's|which agents? are|are any agents?) running$|^(?:any|which) agents(?: are)?(?: running| active| working)?$|^(?:how are|what are)(?: the)? agents(?: doing)?$/.test(
        cleaned,
      )
    ) {
      this.reply(this.summarizeAllStatus());
      return true;
    }

    const targetMatch =
      /^(?:what is|what's|how is|how's) (.+?) doing$/.exec(cleaned) ??
      /^(?:what is|what's) (?:the )?status of (.+)$/.exec(cleaned) ??
      /^status (?:of |for )?(.+)$/.exec(cleaned);
    if (targetMatch) {
      const phrase = targetMatch[1].replace(/^the /, '').trim();
      const summary = this.summarizeTargetStatus(phrase);
      if (summary) {
        this.reply(summary);
        return true;
      }
    }
    return false;
  }

  private summarizeAllStatus(): string {
    const agents = this.manager.list();
    if (agents.length === 0) return 'No agents are running right now.';
    if (agents.length <= 3) {
      return agents
        .map((a) => `${spokenName(a.id)} is ${statusPhrase(a)}.`)
        .join(' ');
    }
    const working = agents.filter(
      (a) => a.status === 'working' || a.status === 'starting',
    ).length;
    const waiting = agents.filter((a) => a.approvals.length > 0).length;
    const idle = agents.filter(
      (a) => a.status === 'idle' && a.approvals.length === 0,
    ).length;
    const parts: string[] = [];
    if (working) parts.push(`${working} working`);
    if (waiting) parts.push(`${waiting} waiting for approval`);
    if (idle) parts.push(`${idle} idle`);
    return `${agents.length} agents: ${parts.length ? parts.join(', ') : 'none active'}.`;
  }

  private summarizeTargetStatus(phrase: string): string | undefined {
    const candidate = phrase.replace(/ (agent|project)$/, '').trim();
    const key = projectKey(candidate);
    if (!key) return undefined;
    const agents = this.manager.list();
    const exact = agents.find(
      (a) => a.id !== a.project && projectKey(a.id) === key,
    );
    if (exact) return `${spokenName(exact.id)} is ${statusPhrase(exact)}.`;
    const byProject = agents.filter((a) => projectKey(a.project) === key);
    if (byProject.length > 0) {
      return byProject
        .map((a) => `${spokenName(a.id)} is ${statusPhrase(a)}.`)
        .join(' ');
    }
    const project = this.fastPath
      ?.listProjects()
      .find((p) => projectKey(p) === key);
    if (project) return `No agent has run in ${spokenName(project)} yet.`;
    return undefined;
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

  private reply(text: string): void {
    this.note(text);
    this.lastPrompt = undefined;
    this.others++;
    this.remember(text);
    this.speech.say(text);
  }

  private remember(text: string): void {
    const time = this.now();
    this.recent = this.recent.filter((r) => time - r.time < ECHO_MS);
    this.recent.push({ words: normalise(text), time });
  }

  // True if the turn is exactly how something the app said lately ended:
  // it may be the app's own voice ("…just say allow billing.").
  // Spaces don't count: Whisper writes "vo sandbox" as "vosandbox".
  isEcho(text: string): boolean {
    const said = normalise(text).replace(/ /g, '');
    const time = this.now();
    if (!said) return false;
    return this.recent.some((r) => {
      if (time - r.time >= ECHO_MS) return false;
      const words = r.words.split(' ');
      return words.some((_, i) => words.slice(i).join('') === said);
    });
  }

  // True if the turn is a run of whole words anywhere in something the app
  // said lately ("Just say switch Atlas to auto and…"), spaces not
  // counting. Only for mode commands: every approval prompt has "yes" in
  // the middle, so an answer is checked against how lines end (isEcho).
  private saidInside(text: string): boolean {
    const said = normalise(text).replace(/ /g, '');
    const time = this.now();
    if (!said) return false;
    return this.recent.some((r) => {
      if (time - r.time >= ECHO_MS) return false;
      const words = r.words.split(' ');
      return words.some((_, i) => {
        let run = '';
        for (const word of words.slice(i)) {
          run += word;
          if (run === said) return true;
          if (run.length >= said.length) return false;
        }
        return false;
      });
    });
  }
}

function statusPhrase(view: AgentView): string {
  if (view.approvals.length > 0) {
    return `waiting for approval to ${view.approvals[0].action}`;
  }
  if (view.status === 'working') return 'working';
  if (view.status === 'starting') return 'starting';
  if (view.status === 'idle') return 'idle';
  if (view.status === 'error') return 'stopped with an error';
  return 'stopped';
}
