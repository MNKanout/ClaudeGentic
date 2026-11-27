// Approvals and mode changes by voice (or typed), handled here in main from
// fixed phrases. They never go through the orchestrator: no model, and no
// text an agent wrote, can approve a request or change a mode. Only what the
// user said or typed can.
//
// A new request is not read out: a lead with helpers can ask many in a row,
// and the user would hear a long backlog. It gets a line in the transcript
// and a short chime from the window. A spoken "allow <project>" or "deny
// <project>" for a request the user hasn't heard reads that one out; then a
// "yes" or "no" (or the same words again) answers it. Typed, they answer at
// once: the user is looking at the card.
//
// A bare "yes" or "no" answers only the approval whose prompt the app spoke
// last, and only in the user's very next turn (within a minute, with nothing
// else spoken since). "allow <project>" or "deny <project>" works for any
// request of that project the user heard.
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
  // The window's short notification sound: a request is waiting. It plays
  // whether or not voice is on.
  chime?(): void;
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
// At most one chime this often, however many requests come in.
export const CHIME_MS = 4_000;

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
  // When the window last chimed for a request.
  private chimedAt = -Infinity;

  constructor(
    private manager: ManagerLike,
    private speech: Speech,
    // Adds a line to the transcript (tone 'error': something went wrong).
    private note: (text: string, tone?: 'error') => void,
    private now: () => number = Date.now,
    private fastPath?: FastPath,
  ) {}

  // A new approval request: a line in the transcript and a chime, never
  // words (see the top of this file).
  announce(project: string, approval: ApprovalView): void {
    this.note(LINES.request(project, approval.action));
    // A new request makes a bare yes unclear (the user may mean the one on
    // the card): it answers nothing until a prompt is read out again.
    this.lastPrompt = undefined;
    this.chime();
  }

  // Read one waiting request out loud, as a prompt: the user asked about it
  // by name, or must hear it again (their answer overlapped the app). Once
  // the voice process reports it spoken, a bare yes or no in the next turn
  // answers it.
  readOut(project: string, approval: ApprovalView): void {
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

  // A voice session is attached again (after a restart, a reconnect, or
  // back from dictation). Requests whose prompt was never heard are not
  // read out one by one (a long backlog): one chime says some are waiting.
  voiceBack(): void {
    const heard = new Set(this.heard.values());
    const unheard = this.manager
      .list()
      .some((agent) =>
        agent.approvals.some((a) => !heard.has(a.id) && !this.sent.has(a.id)),
      );
    if (!unheard) return;
    this.lastPrompt = undefined;
    this.chime();
  }

  // Request `id` no longer waits (answered, refused, its agent stopped, or a
  // mode change): forget it. A prompt for it still on its way may be said
  // anyway (the voice process may have handed it to speech already), so it
  // counts as something else said: a bare yes answers no earlier prompt.
  forget(id: string): void {
    if (this.sent.delete(id)) {
      this.lastPrompt = undefined;
      this.others++;
    }
    this.spokenAt.delete(id);
    for (const [project, heard] of this.heard)
      if (heard === id) this.heard.delete(project);
    if (this.lastPrompt?.id === id) this.lastPrompt = undefined;
  }

  // The window's chime, at most once every CHIME_MS.
  private chime(): void {
    const time = this.now();
    if (time - this.chimedAt < CHIME_MS) return;
    this.chimedAt = time;
    this.speech.chime?.();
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

  // A turn of the user's that is no answer and goes nowhere near the
  // orchestrator (a slash command typed in the chat box): like any turn, it
  // uses up the next one, so a bare yes after it no longer answers the last
  // prompt.
  userTurn(): void {
    this.lastPrompt = undefined;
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
      // A spoken allow or deny takes only a request whose prompt played
      // before this turn began (the one heard last, else the oldest): no
      // request is read out when it comes in, so the user may not know
      // which one is oldest, and a no to one they never heard would be
      // blind. Typing is done looking at the card: it takes the one heard
      // last, else the oldest.
      const candidates =
        turn.epoch === undefined
          ? waiting
          : waiting.filter(
              (a) => (this.spokenAt.get(a.id)?.epoch ?? Infinity) < turn.epoch!,
            );
      approval =
        candidates.find((a) => a.id === this.heard.get(project)) ??
        candidates[0];
      if (!approval) {
        // Nothing the user heard: read the oldest one out in full first,
        // unless its prompt is about to play (held while the user spoke).
        if (!this.sent.has(waiting[0].id)) this.readOut(project, waiting[0]);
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
      this.readOut(project, approval);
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

  // For a turn that began while the app was speaking: true if it may be
  // the app's own voice coming back, so it isn't passed on as the user's
  // words. The voice process never drops a bare yes or no as echo, and an
  // agent or the orchestrator would take one as the user's answer to its
  // question. So: a bare yes or go-ahead always; a bare no when the app
  // said it lately (an agent's answer read out may start "No, …"); two
  // or more words that are a run of something said lately; and three or
  // more words that are mostly the app's own, in order (mostlySaid). A
  // "stop" or "wait", or a "no" the app didn't just say, still goes:
  // that's how the user cuts in.
  mayBeEcho(text: string): boolean {
    const answer = parseAnswer(text, []);
    if (answer?.allow) return true;
    if (answer) return this.saidInside(text) || this.mostlySaid(text);
    return (
      (normalise(text).split(' ').length >= 2 && this.saidInside(text)) ||
      this.mostlySaid(text)
    );
  }

  // An overlapped turn of three or more words, most of which (70%) one
  // recent line said in the same order, is likely that line coming back
  // garbled: a wireless mic with the Mac's speakers defeats the echo
  // canceller, so a word or two comes back wrong and the exact run above
  // misses it. One line at a time: echo is of a single utterance, and
  // words scattered across lines are the user's own. Held turns are
  // answered with "say it again", so a real turn lost this way costs the
  // user one repeat.
  private mostlySaid(text: string): boolean {
    const heard = normalise(text).split(' ').filter(Boolean);
    if (heard.length < 3) return false;
    const time = this.now();
    return this.recent.some((r) => {
      if (time - r.time >= ECHO_MS) return false;
      const words = r.words.split(' ');
      let at = 0;
      let matched = 0;
      for (const word of heard) {
        const found = words.indexOf(word, at);
        if (found === -1) continue;
        matched++;
        at = found + 1;
      }
      return matched >= heard.length * 0.7;
    });
  }

  // True if the turn is a run of whole words anywhere in something the app
  // said lately ("Just say switch Atlas to auto and…"), spaces not
  // counting. Not for answers (mayBeEcho checks a bare yes itself): every
  // approval prompt has "yes" in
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
