// Permission modes, spoken approval prompts, and the spoken answers and mode
// commands that main handles itself (never through the model).
//
// Modes come in three layers: an agent's own override (set on its card, or
// by voice), then its project's mode from the config file, then the global
// mode. Bypass can only come from the config file or a confirmed click on a
// card: never by voice, never from the orchestrator, never globally.
import { readFileSync, realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { PermissionMode } from '@anthropic-ai/claude-agent-sdk';
import type { Mode } from '../shared/types';
import { expandHome } from './config';

export const SDK_MODE: Record<Mode, PermissionMode> = {
  manual: 'default',
  acceptEdits: 'acceptEdits',
  auto: 'auto',
  bypass: 'bypassPermissions',
};

export const MODE_LABEL: Record<Mode, string> = {
  manual: 'Manual',
  acceptEdits: 'Accept edits',
  auto: 'Auto',
  bypass: 'Bypass',
};

// How much each SDK mode lets an agent do without asking. Plan and dontAsk
// never run anything unasked, so they rank with Manual.
const SDK_RANK: Record<PermissionMode, number> = {
  plan: 0,
  dontAsk: 0,
  default: 0,
  acceptEdits: 1,
  auto: 2,
  bypassPermissions: 3,
};

// The app's name for an SDK mode.
export function sdkLabel(mode: PermissionMode): string {
  const entry = Object.entries(SDK_MODE).find(([, sdk]) => sdk === mode);
  return entry ? MODE_LABEL[entry[0] as Mode] : mode;
}

export function sdkRank(mode: PermissionMode): number {
  return SDK_RANK[mode] ?? 3; // an unknown mode counts as the loosest
}

// True when `to` lets an agent do more without asking than `from`.
export function isLooser(to: Mode, from: Mode): boolean {
  return sdkRank(SDK_MODE[to]) > sdkRank(SDK_MODE[from]);
}

// --- What an approval prompt says -------------------------------------------
// Built from fixed phrases only: agent-supplied text (commands, file names,
// titles) is never read out, and no line ends in an answer phrase, so the
// app's own voice coming back through the microphone can't answer it.

const KNOWN_PROGRAMS = new Set([
  'npm',
  'npx',
  'pnpm',
  'yarn',
  'node',
  'git',
  'python',
  'python3',
  'pip',
  'uv',
  'pytest',
  'make',
  'docker',
  'cargo',
  'go',
  'ls',
  'cat',
  'mkdir',
  'touch',
  'cp',
  'mv',
  'rm',
  'grep',
  'find',
  'curl',
]);

export function describeRequest(
  toolName: string,
  input: Record<string, unknown>,
  cwd: string,
): string {
  const tool = toolName.toLowerCase();
  if (tool === 'bash') {
    const command = String(input.command ?? '').trim();
    // Anything chained, redirected or substituted is just "a shell command":
    // naming its first program would undersell it.
    const compound = /[;&|`$<>()\n\\]/.test(command);
    const program = command.split(/\s+/)[0] ?? '';
    return !compound && KNOWN_PROGRAMS.has(program)
      ? `run ${program}`
      : 'run a shell command';
  }
  if (tool === 'edit' || tool === 'multiedit' || tool === 'notebookedit')
    return `change a file${outside(input, cwd)}`;
  if (tool === 'write') return `create a file${outside(input, cwd)}`;
  if (tool === 'webfetch') return 'open a web page';
  if (tool === 'websearch') return 'search the web';
  if (tool.startsWith('mcp__')) return 'use an external tool';
  return 'use a tool';
}

function outside(input: Record<string, unknown>, cwd: string): string {
  const file = input.file_path ?? input.notebook_path;
  if (typeof file !== 'string') return '';
  return isInside(path.resolve(cwd, file), cwd) ? '' : ' outside the project';
}

export function isInside(file: string, dir: string): boolean {
  const relative = path.relative(dir, file);
  return (
    relative === '' ||
    (!relative.startsWith('..') && !path.isAbsolute(relative))
  );
}

// --- Keeping agents out of the app's own folder --------------------------------

// Where a path really points, lower-cased for comparing (macOS disks ignore
// case): ~ expanded, relative to the agent's folder, and symlinks resolved as
// far as the path exists.
export function realPath(p: string, cwd: string, home = os.homedir()): string {
  let current = path.resolve(cwd, expandHome(p, home));
  let rest = '';
  for (;;) {
    try {
      return path.join(realpathSync(current), rest).toLowerCase();
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return path.join(current, rest).toLowerCase();
      rest = path.join(path.basename(current), rest);
      current = parent;
    }
  }
}

// True if a tool call would reach into `dir`. File tools are checked by
// path; shell commands only by name (best effort: a determined command can
// spell a path many ways).
export function touchesDir(
  input: Record<string, unknown>,
  dir: string,
  cwd: string,
  home = os.homedir(),
): boolean {
  const target = realPath(dir, '/', home);
  for (const key of ['file_path', 'notebook_path', 'path']) {
    const value = input[key];
    if (
      typeof value === 'string' &&
      isInside(realPath(value, cwd, home), target)
    )
      return true;
  }
  const command = input.command;
  if (typeof command !== 'string') return false;
  const lower = command.toLowerCase();
  return (
    lower.includes(path.basename(dir).toLowerCase()) ||
    /\.voice-orch/.test(lower)
  );
}

// --- Deny and ask rules from Claude's own settings ---------------------------

export type Rules = { deny: string[]; ask: string[] };

// The deny and ask rules in the user's and the project's Claude settings.
// Agents run with managed settings that make Claude Code ignore those files'
// rules (so their allow rules can't answer for the user); the deny and ask
// rules are handed back to it this way, so they still apply.
export function settingsRules(cwd: string, home = os.homedir()): Rules {
  const rules: Rules = { deny: [], ask: [] };
  const files = [
    path.join(home, '.claude', 'settings.json'),
    path.join(cwd, '.claude', 'settings.json'),
    path.join(cwd, '.claude', 'settings.local.json'),
  ];
  for (const file of files) {
    let permissions: unknown;
    try {
      // Claude Code also reads a file that starts with a byte-order mark.
      permissions = JSON.parse(
        readFileSync(file, 'utf8').replace(/^\uFEFF/, ''),
      )?.permissions;
    } catch {
      continue; // missing or unreadable: Claude Code skips it too
    }
    if (!permissions || typeof permissions !== 'object') continue;
    for (const kind of ['deny', 'ask'] as const) {
      const list = (permissions as Record<string, unknown>)[kind];
      if (Array.isArray(list))
        rules[kind].push(
          ...list.filter((rule): rule is string => typeof rule === 'string'),
        );
    }
  }
  return rules;
}

// "vo-sandbox" reads better as "vo sandbox".
export function spokenName(project: string): string {
  return project.replace(/[-_.]+/g, ' ').trim();
}

export function approvalPrompt(project: string, action: string): string {
  const name = spokenName(project);
  return `${name} wants to ${action}. Answer yes or no for ${name}.`;
}

// Everything else the app says about approvals and modes. None of these may
// end in something that parses as an answer or a mode command (tested).
export const LINES = {
  allowed: (project: string, action: string) =>
    `Done, ${spokenName(project)} may ${action}.`,
  denied: (project: string, action: string) =>
    `Okay, ${spokenName(project)} won't ${action}.`,
  nothingWaiting: (project: string) =>
    `Nothing from ${spokenName(project)} is waiting for an answer.`,
  whichAgent: 'Which agent? Say allow or deny and its name.',
  overlap:
    'I heard that while I was talking. Wait a moment, then say it again.',
  noBypass: 'Bypass can only be set by clicking the card.',
  unknownAgent: 'There is no agent by that name.',
  modeSet: (project: string, mode: Mode) =>
    `Done. ${spokenName(project)} is now in ${MODE_LABEL[mode]} mode.`,
  globalSet: (mode: Mode) =>
    `Done. Everything is now in ${MODE_LABEL[mode]} mode.`,
};

// --- Spoken answers and mode commands ---------------------------------------

// Whole turns only. Saying no is always safe, so a few more ways count.
const ALLOW =
  /^(yes|allow|allow it|approve|go ahead|yes (allow it|allow|approve|go ahead))$/;
const DENY = /^(no )?(no|nope|deny|deny it|don't|don't allow it)$/;

export function normalise(text: string): string {
  return text
    .toLowerCase()
    .replace(/[’‘]/g, "'")
    .replace(/[^a-z0-9' ]+/g, ' ')
    .replace(/\b(please|thanks|thank you)\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// Project names compare without case, hyphens and spaces ("vo sandbox",
// "VO-Sandbox" and "vosandbox" are the same).
export function projectKey(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, '');
}

function matchProject(spoken: string, projects: string[]): string | undefined {
  // "the billing agent" is billing.
  const name = spoken
    .replace(/^the /, '')
    .replace(/ (agent|agents|project)$/, '');
  const key = projectKey(name);
  if (!key) return undefined;
  const found = projects.filter((p) => projectKey(p) === key);
  return found.length === 1 ? found[0] : undefined;
}

export type Answer = { allow: boolean; project?: string };

// A bare "yes" / "no" (for the approval just announced), or a named
// "allow <project>" / "deny <project>". Anything else: undefined.
export function parseAnswer(
  text: string,
  projects: string[],
): Answer | undefined {
  const words = normalise(text);
  if (ALLOW.test(words)) return { allow: true };
  if (DENY.test(words)) return { allow: false };
  const named = /^(allow|approve|deny|reject) (.+)$/.exec(words);
  if (!named) return undefined;
  const project = matchProject(named[2], projects);
  if (!project) return undefined;
  return { allow: named[1] === 'allow' || named[1] === 'approve', project };
}

export type ModeCommand =
  | { target: string; mode: Mode }
  | { target: undefined; mode: Mode };

const MODE_WORDS: [RegExp, Mode][] = [
  [/^manual( mode)?$/, 'manual'],
  [/^(accept|except|expect)(ing)? (all )?edits?( mode)?$/, 'acceptEdits'],
  [/^(auto|automatic|otto)( mode)?$/, 'auto'],
  [/^by ?pass( mode)?$/, 'bypass'],
];

export const ALL = '*';

// "switch <project> to <mode>", "set everything to <mode> mode". The whole
// turn must be the command, and short. `target` is the project, ALL for
// everything, or undefined when the name matches no agent. Returns undefined
// for anything that isn't a mode command.
export function parseModeCommand(
  text: string,
  projects: string[],
): ModeCommand | undefined {
  const words = normalise(text);
  if (words.split(' ').length > 10) return undefined;
  const match =
    /^(switch|set|put|change|turn) (.+?) (to|into|in|on) (.+)$/.exec(words);
  if (!match) return undefined;
  const mode = MODE_WORDS.find(([pattern]) => pattern.test(match[4]))?.[1];
  if (!mode) return undefined;
  // "switch everything back to manual"
  const who = match[2].replace(/ back$/, '');
  if (
    /^(the )?(everything|all|all agents|every agent|everyone|everybody)$/.test(
      who,
    )
  )
    return { target: ALL, mode };
  return { target: matchProject(who, projects), mode };
}
