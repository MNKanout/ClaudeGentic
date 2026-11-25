// Permission modes, spoken approval prompts, and the spoken answers and mode
// commands that main handles itself (never through the model).
//
// Modes come in three layers: an agent's own override (set on its card, or
// by voice), then its project's mode from the config file, then the global
// mode. Bypass can only come from the config file or a confirmed click on a
// card: never by voice, never from the orchestrator, never globally.
import {
  existsSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  statSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Options, PermissionMode } from '@anthropic-ai/claude-agent-sdk';
import type { Mode } from '../shared/types';
import { configDir, expandHome } from './config';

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
export function realPath(
  p: string,
  cwd: string,
  home = os.homedir(),
  depth = 0,
): string {
  let current = path.resolve(cwd, expandHome(p, home));
  let rest = '';
  for (;;) {
    try {
      return path.join(realpathSync(current), rest).toLowerCase();
    } catch {
      // A symlink whose target doesn't exist yet: writing through it
      // creates the target, so it is where the link points.
      if (depth < 20) {
        try {
          const target = readlinkSync(current);
          return realPath(
            path.join(path.resolve(path.dirname(current), target), rest),
            '/',
            home,
            depth + 1,
          );
        } catch {
          // not a symlink
        }
      }
      const parent = path.dirname(current);
      if (parent === current) return path.join(current, rest).toLowerCase();
      rest = path.join(path.basename(current), rest);
      current = parent;
    }
  }
}

// The same, the way the operating system resolves it: ".." after a
// symlink leaves the symlink's target, not the folder that holds it. The
// path is not normalised before the OS sees it.
export function osRealPath(
  p: string,
  cwd: string,
  home = os.homedir(),
): string {
  const expanded = p === '~' || p.startsWith('~/') ? home + p.slice(1) : p;
  let current = path.isAbsolute(expanded) ? expanded : `${cwd}/${expanded}`;
  let rest = '';
  for (;;) {
    try {
      return path.join(realpathSync.native(current), rest).toLowerCase();
    } catch {
      const cut = current.replace(/\/+$/, '').lastIndexOf('/');
      if (cut <= 0) return path.resolve(current, rest).toLowerCase();
      rest = path.join(current.slice(cut + 1), rest);
      current = current.slice(0, cut);
    }
  }
}

export function touchesDir(
  input: Record<string, unknown>,
  dir: string,
  cwd: string,
  home = os.homedir(),
): boolean {
  const target = realPath(dir, '/', home);
  for (const key of ['file_path', 'notebook_path', 'path']) {
    const value = input[key];
    // Longer than any real path: refuse rather than spend seconds on it.
    if (typeof value === 'string' && value.length > 4096) return true;
    if (
      typeof value === 'string' &&
      (isInside(realPath(value, cwd, home), target) ||
        isInside(osRealPath(value, cwd, home), target))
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

// --- Keeping agents inside their folder ----------------------------------------

// System folders shell commands may name without being refused as reads
// outside the agent's folder (programs and /dev/null). The sandbox lets
// commands read them anyway; only the home folder is locked. Temporary
// folders are left out on purpose: other programs' files live there, so a
// command naming them is asked about.
export const SYSTEM_READ_PATHS = [
  '/dev/null',
  '/dev/stdin',
  '/dev/stdout',
  '/dev/stderr',
  '/usr',
  '/bin',
  '/sbin',
  '/opt/homebrew',
  '/etc',
  '/private/etc',
  // Apple's developer tools: the python3 a plugin's venv links to lands
  // here (venv/bin/python -> /Library/Developer/CommandLineTools/...).
  '/Library/Developer/CommandLineTools',
  '/Applications/Xcode.app/Contents/Developer',
];

// The system folders programs live in (no /etc or /dev): where a plugin's
// own programs, such as its venv's python, really land once their links
// are followed. Only for agents that run an allowed plugin (readAllowRules).
export const PROGRAM_PATHS = [
  '/usr',
  '/bin',
  '/sbin',
  '/opt/homebrew',
  '/Library/Developer/CommandLineTools',
  '/Applications/Xcode.app/Contents/Developer',
];

// Where a path really is, both ways Node can say it: through links, and
// with the letter case on disk. Nothing for a path that doesn't exist yet.
function realSpellings(p: string): string[] {
  const out: string[] = [];
  try {
    out.push(realpathSync(p));
  } catch {
    // not there (yet)
  }
  try {
    out.push(realpathSync.native(p));
  } catch {
    // not there (yet)
  }
  return out;
}

// Every spelling a read of these folders may arrive by: each as written,
// then where it really is. Claude Code compares paths as written, letter
// case included, and follows no link in a listed path, so a folder reached
// through a link (/var -> /private/var) must be listed both ways.
export function pathSpellings(
  paths: string[],
  resolve: (p: string) => string[] = realSpellings,
): string[] {
  return [...new Set(paths.flatMap((p) => [p, ...resolve(p)]))];
}

// Claude Code's read block (blockReadsOutsideWorkingDirectories) asks about
// any shell command that hands a path outside the agent's folder to a
// program, in every mode, Bypass included, and neither Auto nor Bypass
// can answer it. Exempting a plugin's folders (blockReadsExemptPaths) is
// not enough: that only lets a Read allow rule decide. So an agent running
// an allowed plugin gets these rules: its plugins' own folders and the
// system program folders, every spelling, so
//   "<data>/venv/bin/python" "<plugin>/scripts/build_html.py"
// stops asking just for naming them. They lift only that check: the shell
// command itself still goes through the mode (Manual still asks, Auto's
// classifier still decides), and the sandbox still lets it write only in
// its folder. In Manual, reading those folders with Read, Grep or Glob no
// longer asks: they are read-only grants the user made by allowing the
// plugin. Likely too (not checked against Claude Code): a read-only shell
// command it lets run unasked, such as cat, ls or grep, naming only these
// folders (the plugin's, or /usr, /opt/homebrew and the developer tools)
// no longer asks in Manual either. The sandbox still lets it write only
// in its folder, with no network. No rules at all without an allowed plugin.
//
// A path a rule could read as a pattern (* ? [ ] { } ( ) \ or white space)
// gets no rule, so the call still asks rather than matching more.
export function readAllowRules(
  readDirs: string[],
  resolve: (p: string) => string[] = realSpellings,
): string[] {
  if (readDirs.length === 0) return [];
  return pathSpellings([...readDirs, ...PROGRAM_PATHS], resolve)
    .filter(
      (p) =>
        p.startsWith('/') &&
        p !== '/' &&
        !/[*?[\]{}()\\\s]/.test(p) &&
        !p.split('/').includes('..'),
    )
    .map((p) => p.replace(/\/+$/, ''))
    .flatMap((p) => [`Read(/${p})`, `Read(/${p}/**)`]);
}

// Paths in the home folder that everyday tools need to read: git's own
// config, and programs installed for this user. Only those that exist are
// let through, and only for reading.
export const HOME_TOOL_PATHS = [
  '.gitconfig',
  '.config/git',
  '.local/bin',
  '.cargo/bin',
  '.nvm',
  '.bun/bin',
  '.deno/bin',
  '.pyenv',
  '.rbenv',
  '.volta',
];

// The SDK options that lock an agent inside `cwd`, in every permission mode,
// Bypass included:
// - its file tools (Read, Write, Edit, Grep, Glob) refuse paths outside
//   `cwd` (blockReads/WritesOutsideWorkingDirectories: no allow rule, mode or
//   answer lifts them), and a shell command that names an outside path is
//   refused or asked about;
// - every shell command runs in the macOS sandbox, which can't read the home
//   folder or other disks outside `cwd`, or write anywhere outside it, whatever the command
//   does at run time. Commands may not leave the sandbox.
// These are SDK options, not managed settings: an IT-managed settings tier on
// the Mac would drop managed settings, never these.
//
// `readDirs`: folders the agent may also read, never write (an allowed
// plugin's folder and data folder, pluginAccess.ts). They are exempt from
// the read block by every spelling (pathSpellings); the Read allow rules
// that let a shell command name them are in the managed tier
// (readAllowRules), where the app's other rules are.
export function boundaryOptions(
  cwd: string,
  protectedDir?: string,
  home = os.homedir(),
  exists: (p: string) => boolean = existsSync,
  readDirs: string[] = [],
  resolve: (p: string) => string[] = realSpellings,
): Pick<Options, 'sandbox' | 'settings'> {
  const tools = HOME_TOOL_PATHS.map((p) => path.join(home, p)).filter(exists);
  const protectedPaths = protectedDir ? [protectedDir] : [];
  return {
    sandbox: {
      enabled: true,
      allowUnsandboxedCommands: false,
      filesystem: {
        // The home folder, and other disks.
        denyRead: [home, '/Volumes', ...protectedPaths],
        allowRead: [cwd, ...tools, ...readDirs],
        allowWrite: [cwd],
        denyWrite: protectedPaths,
      },
    },
    settings: {
      permissions: {
        blockReadsOutsideWorkingDirectories: true,
        blockWritesOutsideWorkingDirectories: true,
        blockReadsExemptPaths: [
          ...new Set([
            ...SYSTEM_READ_PATHS,
            ...pathSpellings(readDirs, resolve),
          ]),
        ],
        workingDirectoriesAsGiven: [cwd],
      },
    },
  };
}

// Tools that only read.
const READ_ONLY_TOOLS = new Set(['Read', 'Glob', 'Grep', 'LS', 'NotebookRead']);

// True if `toolName` only reads and every path it names is inside one of
// `dirs` (an agent's read-only folders), however the path is spelled.
export function readsInside(
  toolName: string,
  input: Record<string, unknown>,
  dirs: string[],
  cwd: string,
  home = os.homedir(),
): boolean {
  if (dirs.length === 0 || !READ_ONLY_TOOLS.has(toolName)) return false;
  const targets = dirs.map((d) => realPath(d, '/', home));
  let named = false;
  for (const key of ['file_path', 'notebook_path', 'path']) {
    const value = input[key];
    if (typeof value !== 'string') continue;
    if (value.length > 4096) return false;
    named = true;
    for (const resolved of [
      realPath(value, cwd, home),
      osRealPath(value, cwd, home),
    ])
      if (!targets.some((t) => isInside(resolved, t))) return false;
  }
  return named;
}

// A shell command with the read-only folders' own paths taken out, for the
// text check of the app's folder (touchesDir): an allowed plugin's data
// folder lives inside it, and naming "<data folder>/venv/bin/python" is
// fine. A command with any ".." keeps them, so "<data folder>/../.." is
// still caught. The sandbox refuses the rest of that folder either way.
export function withoutReadDirs(command: string, dirs: string[]): string {
  if (dirs.length === 0 || /(^|[\\/\s'"=:])\.\.($|[\\/\s'"])/.test(command))
    return command;
  let out = command;
  for (const dir of [...dirs].sort((a, b) => b.length - a.length))
    out = out.split(dir).join('');
  return out;
}

// True if a file tool's path (file_path, notebook_path or path) leads outside
// `dir`, however it is spelled (~, .., symlinks). When `exemptDir` is passed
// (defaulting to ~/.claude for legacy calls; pass null for standalone/Antigravity),
// paths inside it are left to the runtime's own checks.
export function leavesDir(
  input: Record<string, unknown>,
  dir: string,
  cwd: string,
  home = os.homedir(),
  exemptDir: string | null = path.join(home, '.claude'),
): boolean {
  const target = realPath(dir, '/', home);
  const exempt = exemptDir ? realPath(exemptDir, '/', home) : undefined;
  for (const key of ['file_path', 'notebook_path', 'path']) {
    const value = input[key];
    if (typeof value !== 'string') continue;
    if (value.length > 4096) return true;
    for (const resolved of [
      realPath(value, cwd, home),
      osRealPath(value, cwd, home),
    ]) {
      if (exempt && isInside(resolved, exempt)) continue;
      if (!isInside(resolved, target)) return true;
    }
  }
  return false;
}

// True if a file tool's path names a file inside `dir` (however it is
// spelled), and no part of it below `dir` is hidden: a hidden file or
// folder (.git, .claude, .mcp.json…) is where settings and hooks live, which
// even Accept edits leaves to the user.
export function editsInside(
  input: Record<string, unknown>,
  dir: string,
  home = os.homedir(),
): boolean {
  const file = input.file_path ?? input.notebook_path;
  if (typeof file !== 'string' || leavesDir(input, dir, dir, home, null))
    return false;
  const target = realPath(dir, '/', home);
  return [realPath(file, dir, home), osRealPath(file, dir, home)].every(
    (resolved) => {
      const relative = path.relative(target, resolved);
      return (
        relative !== '' &&
        relative.split(path.sep).every((part) => !part.startsWith('.'))
      );
    },
  );
}

// True if a Read is of the agent's own saved tool output: Claude Code saves
// a long output in <claude folder>/projects/<folder>/<session id>/tool-results/
// and has the agent read it back. Only that session's folder counts, so an
// agent can't read another agent's transcripts or outputs.
export function isOwnToolOutput(
  input: Record<string, unknown>,
  claudeDir: string,
  sessionId: string,
  cwd: string,
  home = os.homedir(),
): boolean {
  const value = input.file_path;
  if (typeof value !== 'string' || value.length > 4096) return false;
  if (!/^[A-Za-z0-9-]+$/.test(sessionId)) return false;
  const projects = realPath(path.join(claudeDir, 'projects'), '/', home);
  return [realPath(value, cwd, home), osRealPath(value, cwd, home)].every(
    (resolved) => {
      if (!isInside(resolved, projects)) return false;
      const parts = path.relative(projects, resolved).split(path.sep);
      return (
        parts.length >= 4 &&
        parts[1] === sessionId &&
        parts[2] === 'tool-results' &&
        parts.every((part) => part !== '' && part !== '..')
      );
    },
  );
}

// Why a folder can't be the workspace (undefined: it can). Agents could reach
// everything in it, so it may not be the home folder or hold it, and it may
// not hold, or be inside, the app's own folder or Claude Code's.
export function checkWorkspace(
  dir: string,
  home = os.homedir(),
  appDir = configDir(home),
): string | undefined {
  const expanded = expandHome(dir, home);
  let real: string;
  try {
    real = realpathSync(expanded);
    if (!statSync(real).isDirectory()) return `${dir} is not a folder.`;
  } catch {
    return `${dir} does not exist.`;
  }
  const folder = realPath(real, '/', home);
  if (isInside(realPath(home, '/', home), folder))
    return 'Pick a smaller folder, such as ~/dev: this one holds your whole home folder.';
  for (const off of [
    appDir,
    path.join(home, '.claude'),
    path.join(home, '.gemini'),
  ]) {
    const offPath = realPath(off, '/', home);
    if (isInside(folder, offPath) || isInside(offPath, folder)) {
      const display =
        off === home
          ? '~'
          : off.startsWith(`${home}${path.sep}`)
            ? `~${off.slice(home.length)}`
            : off;
      return `Agents may not work in or around ${display}: it holds settings that control them.`;
    }
  }
  return undefined;
}

// --- Showing agent text on the card -------------------------------------------

// Characters that hide or reorder text (bidirectional controls, zero-width
// marks, other control characters) are shown as visible codes, so what the
// card shows is what runs. Newlines and tabs stay.
export function visible(text: string): string {
  return text.replace(
    // These characters are exactly what it looks for.
    // oxlint-disable-next-line no-control-regex, no-misleading-character-class
    /[\u0000-\u0008\u000B-\u001F\u007F-\u009F\u00AD\u034F\u061C\u115F\u1160\u17B4\u17B5\u180B-\u180F\u200B-\u200F\u2028-\u202E\u2060-\u206F\u3164\uFE00-\uFE0F\uFEFF\uFFA0\uFFF9-\uFFFB\u{E0000}-\u{E007F}\u{E0100}-\u{E01EF}]/gu,
    (c) =>
      `⟨U+${c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}⟩`,
  );
}

// Long text keeps its start and its end, and says how much is left out.
export function headAndTail(text: string, max = 5000): string {
  if (text.length <= max) return text;
  const head = Math.floor(max * 0.6);
  const tail = max - head;
  const hidden = text.length - head - tail;
  return `${text.slice(0, head)}\n… ${hidden} characters not shown …\n${text.slice(-tail)}`;
}

// --- Deny and ask rules from Claude's own settings ---------------------------

export type Rules = { deny: string[]; ask: string[] };

// The deny and ask rules in the user's and the project's Claude settings.
// Agents run with managed settings that make Claude Code ignore those files'
// rules (so their allow rules can't answer for the user); the deny and ask
// rules are handed back to it this way, so they still apply. With the app's
// own Claude login (claudeDir), Claude Code no longer reads ~/.claude, so
// the user's own rules there are read too: they apply to app agents as well.
export function settingsRules(
  cwd: string,
  home = os.homedir(),
  claudeDir?: string,
): Rules {
  const rules: Rules = { deny: [], ask: [] };
  const files = [
    path.join(home, '.claude', 'settings.json'),
    ...(claudeDir ? [path.join(claudeDir, 'settings.json')] : []),
    path.join(cwd, '.claude', 'settings.json'),
    path.join(cwd, '.claude', 'settings.local.json'),
  ];
  for (const file of files) {
    let text: string;
    try {
      text = readFileSync(file, 'utf8');
    } catch {
      continue; // no such file
    }
    // Claude Code also reads a file that starts with a byte-order mark, and
    // treats an empty one as {}.
    const json = text.replace(/^\uFEFF/, '');
    if (!json.trim()) continue;
    let permissions: unknown;
    try {
      permissions = JSON.parse(json)?.permissions;
    } catch {
      // Its deny rules might matter: don't start an agent without them.
      // (The parser's message quotes the file, which may hold a secret.)
      throw new Error(
        `${file} could not be read: it is not valid JSON. Fix or remove it, then start the agent again.`,
      );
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

// "vo-sandbox" reads better as "vo sandbox", "billing#2" as "billing 2".
export function spokenName(project: string): string {
  return project.replace(/[-_.#]+/g, ' ').trim();
}

export function approvalPrompt(project: string, action: string): string {
  const name = spokenName(project);
  // A project called "allow" or "allow-billing" would make the prompt end in
  // an answer ("…for allow billing"). "folder" is never stripped from a
  // name, so "the allow billing folder" matches no project.
  const risky = /\b(yes|no|nope|allow|approve|deny|reject|don't|go)\b/.test(
    normalise(name),
  );
  const last = risky ? `the ${name} folder` : name;
  return `${name} wants to ${action}. Answer yes or no for ${last}.`;
}

// Everything else the app says about approvals and modes. None of these may
// end in something that parses as an answer or a mode command (tested).
export const LINES = {
  // A new request, in the transcript only: the window chimes instead of
  // reading it out ("allow <project>" reads it out as approvalPrompt).
  request: (project: string, action: string) =>
    `${spokenName(project)} wants to ${action}.`,
  // Switched to a looser mode while requests waited: they were refused as
  // "not run yet", and the agent tries them again under the new mode.
  retried: (project: string, mode: Mode) =>
    `${spokenName(project)} is in ${MODE_LABEL[mode]} mode now: its waiting requests were dropped, and it will try them again.`,
  allowed: (project: string, action: string) =>
    `Done, ${spokenName(project)} may ${action}.`,
  denied: (project: string, action: string) =>
    `Okay, ${spokenName(project)} won't ${action}.`,
  nothingWaiting: (project: string) =>
    `Nothing from ${spokenName(project)} is waiting for an answer.`,
  whichAgent: 'Which agent? Say allow or deny and its name.',
  // Several agents of one project are waiting: nothing is answered until the
  // user names one ("allow billing 2").
  severalWaiting: (ids: string[]) => {
    const names = ids.map(spokenName);
    const list = `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;
    const all = names.length === 2 ? 'both' : 'all';
    return `${list} are ${all} waiting. Which one? Say allow or deny and its name.`;
  },
  stoppedAgent: (id: string) => `${spokenName(id)} has stopped.`,
  overlap:
    'I heard that while I was talking. Wait a moment, then say it again.',
  noBypass: 'Bypass can only be set by clicking the card.',
  unknownAgent: 'There is no agent by that name.',
  modeSet: (project: string, mode: Mode) =>
    `Done. ${spokenName(project)} is now in ${MODE_LABEL[mode]} mode.`,
  // The global mode: what agents without a mode of their own get.
  globalSet: (mode: Mode) =>
    `Done. The global mode is now ${MODE_LABEL[mode]}.`,
  // Announcements: the project name only, never anything an agent wrote.
  finished: (project: string) => `${spokenName(project)} is done.`,
  failed: (project: string) => `${spokenName(project)} stopped with an error.`,
  // Talking to one agent (it, or its project, is picked).
  notRunning: (project: string) =>
    `${spokenName(project)} has stopped. Clear the target to talk to the orchestrator.`,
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

// The ways a spoken name may be meant: "the billing agent back" may be
// "billing", "the billing agent", "billing agent back"… ("back" in "switch
// billing back to manual" is not part of the name, nor "chat" in "the
// jobagento chat").
function nameForms(spoken: string): string[] {
  const forms = new Set<string>();
  for (const the of [false, true])
    for (const back of [false, true])
      for (const agent of [false, true]) {
        let name = spoken;
        if (the) name = name.replace(/^the /, '');
        if (back) name = name.replace(/ back$/, '');
        if (agent)
          name = name.replace(/ (agent|agents|lead|project|chat)$/, '');
        forms.add(name);
      }
  return [...forms];
}

// The project a spoken name means. Every reading of it must agree: with
// agents "web" and "web-project", "the web project" names no one.
function matchProject(spoken: string, projects: string[]): string | undefined {
  const exact = (name: string) => {
    const key = projectKey(name);
    const found = key ? projects.filter((p) => projectKey(p) === key) : [];
    return found.length === 1 ? found[0] : undefined;
  };
  const found = new Set(
    nameForms(spoken)
      .map(exact)
      .filter((p) => p !== undefined),
  );
  return found.size === 1 ? [...found][0] : undefined;
}

export type Answer = { allow: boolean; project?: string };

// A bare "yes" / "no" (for the approval just read out), or a named
// "allow <project>" / "deny <project>". Anything else: undefined.
export function parseAnswer(
  text: string,
  projects: string[],
): Answer | undefined {
  const words = normalise(text);
  if (ALLOW.test(words)) return { allow: true };
  if (DENY.test(words)) return { allow: false };
  // "No, deny billing" and "yes, allow billing" too, never mixed.
  const named =
    /^(?:yes )?(allow|approve) (.+)$/.exec(words) ??
    /^(?:no )?(deny|reject) (.+)$/.exec(words);
  if (!named) return undefined;
  const project = matchProject(named[2], projects);
  if (!project) return undefined;
  return { allow: named[1] === 'allow' || named[1] === 'approve', project };
}

// `target` is a project (every running agent of it), ALL for everything, or
// undefined when the name matches no agent. `byName`: it was one agent's
// made-up name ("Atlas"), so it means that agent only.
export type ModeCommand = {
  target: string | undefined;
  mode: Mode;
  byName?: boolean;
};

// How each mode is said, with the spellings speech-to-text gives it ("odo",
// "oto", "audo" and "otto" are how it often writes "auto"). "the" before it
// and "mode" after it may be left out.
const MODE_WORDS: [RegExp, Mode][] = [
  [/^(manual|manuel|manually)$/, 'manual'],
  [
    /^(accept|accepts|accepted|except|expect)(ing)? (all )?(edit|edits|its|it's)$/,
    'acceptEdits',
  ],
  [/^(auto|automatic|otto|odo|oto|audo)$/, 'auto'],
  [/^(by|bye|bi) ?pass$/, 'bypass'],
];

// everyday: a looser form, where "automatic" alone is an ordinary word
// ("make billing automatic"): there it counts only as "automatic mode".
function modeWord(said: string, everyday = false): Mode | undefined {
  const bare = said.replace(/^the /, '');
  if (everyday && bare === 'automatic') return undefined;
  const words = bare.replace(/ mode$/, '');
  return MODE_WORDS.find(([pattern]) => pattern.test(words))?.[1];
}

export const ALL = '*';

// Polite words around a command ("can you…", "…now"; "please" and "thanks"
// are already gone, see normalise). They don't count towards its length.
const LEAD_IN =
  /^(hey|hi|ok|okay|so|now|just|can you|could you|would you|will you)( |$)/;
const TRAIL = /( |^)(now|right now|for me)$/;

function withoutPoliteWords(words: string): string {
  for (let text = words; ; ) {
    const next = text.replace(LEAD_IN, '').replace(TRAIL, '').trim();
    if (next === text) return text;
    text = next;
  }
}

// The agent whose made-up name the user said ("Atlas"), if exactly one has
// it. `names`: each agent's name, to its id. A name never takes "the" on
// its own: "the banner" is a thing, "the Banner agent" is the agent.
function matchName(
  spoken: string,
  names: Record<string, string>,
): string | undefined {
  if (spoken.startsWith('the ') && !/ (agents?|lead)( back)?$/.test(spoken))
    return undefined;
  const entries = Object.entries(names);
  const found = new Set(
    nameForms(spoken).flatMap((form) => {
      const key = projectKey(form);
      const ids = key
        ? entries
            .filter(([name]) => projectKey(name) === key)
            .map(([, id]) => id)
        : [];
      return ids.length === 1 ? ids : [];
    }),
  );
  return found.size === 1 ? [...found][0] : undefined;
}

// Who a spoken name means: everything, a project or chat, or one agent by
// its name. A name that could be a project and another agent's name means
// no one: never a guess.
function matchTarget(
  spoken: string,
  projects: string[],
  names: Record<string, string>,
): Pick<ModeCommand, 'target' | 'byName'> | undefined {
  // "switch everything back to manual"
  if (
    nameForms(spoken).some((name) =>
      /^(everything|all|all agents|every agent|everyone|everybody)$/.test(name),
    )
  )
    return { target: ALL };
  const project = matchProject(spoken, projects);
  const named = matchName(spoken, names);
  if (project && named && project !== named) return undefined;
  if (project) return { target: project };
  if (named) return { target: named, byName: true };
  return undefined;
}

const VERBS = new Set(['switch', 'set', 'put', 'change', 'turn', 'move']);
const TO = new Set(['to', 'into', 'in', 'on', 'onto']);

// A mode command: the whole turn, and short. "switch <name> to <mode>" (or
// set, put, change, turn, move; "from <mode>" may come before the "to"),
// "make <name> <mode>", "use <mode> for <name>", "<mode> for <name>",
// "<name> in <mode>"; polite words around it are fine ("can you put Atlas
// in auto mode please"). The name is a project's or chat's, an agent's
// made-up name, or everything. Only the first form, a verb then the name,
// counts with a name that matches no agent (target undefined, so the app
// says so); the others are ordinary enough that such a turn is the
// orchestrator's. Returns undefined for anything that isn't a mode command.
export function parseModeCommand(
  text: string,
  projects: string[],
  names: Record<string, string> = {},
): ModeCommand | undefined {
  const words = withoutPoliteWords(normalise(text)).split(' ');
  if (words.length < 2 || words.length > 10) return undefined;
  const said = (from: number, to = words.length) =>
    words.slice(from, to).join(' ');

  if (VERBS.has(words[0]))
    for (let i = 2; i < words.length - 1; i++) {
      if (!TO.has(words[i])) continue;
      const mode = modeWord(said(i + 1));
      if (!mode) continue;
      // "switch Atlas from manual to auto": the mode it is in now is not
      // part of the name.
      const from = words.indexOf('from', 2);
      const end =
        from > 0 && from < i && modeWord(said(from + 1, i)) ? from : i;
      return {
        mode,
        ...(matchTarget(said(1, end), projects, names) ?? {
          target: undefined,
        }),
      };
    }

  // [who, mode, everyday] as each looser form would split the turn, in
  // order. everyday: see modeWord.
  const readings: [string, string, boolean][] = [];
  for (let i = 1; i < words.length; i++) {
    if (words[0] === 'make' && i >= 2)
      readings.push([said(1, i), said(i), true]);
    if (
      words[0] === 'use' &&
      i >= 2 &&
      (words[i] === 'for' || words[i] === 'on')
    )
      readings.push([said(i + 1), said(1, i), false]);
    if (words[i] === 'for') readings.push([said(i + 1), said(0, i), true]);
    if (TO.has(words[i])) readings.push([said(0, i), said(i + 1), true]);
  }
  for (const [who, how, everyday] of readings) {
    const mode = who && how ? modeWord(how, everyday) : undefined;
    const target = mode && matchTarget(who, projects, names);
    if (mode && target) return { mode, ...target };
  }
  return undefined;
}
