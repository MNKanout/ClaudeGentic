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
import { configDir, expandHome, oldConfigDir } from './config';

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

// The folders agents may not touch: the app's own folder (config and the
// Claude login), its folder from before the rename while that is still there
// (`oldDir`, given when it exists: one that couldn't be moved may still hold
// the old config, login and sign-ins), and Electron's data folder, which
// holds the built-in browser's logins.
export function protectedFolders(
  appDir: string,
  userData: string,
  oldDir?: string,
): string[] {
  return [appDir, ...(oldDir ? [oldDir] : []), userData];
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
  const base = path.basename(dir).toLowerCase();
  // A hidden folder (.claudegentic) is named by its own name. Any other
  // (the app's data folder, ClaudeGentic) is also a repository's, a
  // program's and a project's name, so only its path counts: the sandbox
  // keeps shell reads out of it either way.
  const named = base.startsWith('.')
    ? lower.includes(base)
    : [dir, path.relative(home, dir)].some(
        (spelling) =>
          spelling !== '' &&
          lower.replace(/[\\'"]/g, '').includes(spelling.toLowerCase()),
      );
  return named || /\.voice-orch/.test(lower);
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
  protectedDir?: string | string[],
  home = os.homedir(),
  exists: (p: string) => boolean = existsSync,
  readDirs: string[] = [],
  resolve: (p: string) => string[] = realSpellings,
): Pick<Options, 'sandbox' | 'settings'> {
  const tools = HOME_TOOL_PATHS.map((p) => path.join(home, p)).filter(exists);
  const protectedPaths = [protectedDir ?? []].flat();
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
// `dir`, however it is spelled (~, .., symlinks). Paths inside `exemptDir`
// (~/.claude by default) are left to the runtime's own checks; pass null to
// exempt nothing.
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
// not hold, or be inside, the app's own folder (also its folder from before
// the rename, which may still hold the old login) or Claude Code's.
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
    oldConfigDir(home),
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
const HIDDEN =
  // These characters are exactly what it looks for.
  // oxlint-disable-next-line no-control-regex, no-misleading-character-class
  /[\u0000-\u0008\u000B-\u001F\u007F-\u009F\u00AD\u034F\u061C\u115F\u1160\u17B4\u17B5\u180B-\u180F\u200B-\u200F\u2028-\u202E\u2060-\u206F\u3164\uFE00-\uFE0F\uFEFF\uFFA0\uFFF9-\uFFFB\u{E0000}-\u{E007F}\u{E0100}-\u{E01EF}]/gu;

export function visible(text: string): string {
  return text.replace(
    HIDDEN,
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

// --- The short approval card ----------------------------------------------------
// A request shows in two lines: what it is and what it's for, then what it
// may touch. "What it's for" is the agent's own description: model text,
// shown as its words, never trusted, and never able to change an answer.
// What it may touch is worked out here from the call itself, never from
// that description. Spotting is rough and leans to saying too much: a
// missed warning is worse than an extra one, and nothing here ever says a
// call is safe. The exact call stays one click away on the card.

export const EFFECT = {
  admin: 'admin (sudo)',
  deletes: 'deletes files',
  installs: 'installs packages',
  internet: 'uses the internet',
  changes: 'changes files',
  outside: 'outside the project folder',
  noSandbox: 'without the sandbox',
} as const;
const EFFECT_ORDER: string[] = Object.values(EFFECT);

// Model text on one line: hidden characters and line breaks gone, spaces
// squeezed, cut to `max` characters.
export function oneLine(text: string, max: number): string {
  const flat = text
    .replace(/[\r\n\u0085\u2028\u2029]/g, ' ')
    .replace(HIDDEN, '')
    .replace(/\s+/g, ' ')
    .trim();
  const chars = Array.from(flat);
  return chars.length > max
    ? `${chars
        .slice(0, max - 1)
        .join('')
        .trimEnd()}…`
    : flat;
}

// Tools whose description field says what the call is for. Any other
// tool's description is data (an external tool's may be a whole job ad).
const PURPOSE_TOOLS = new Set(['Bash', 'Agent', 'Task']);

// What the agent says the call is for, in its own words, or undefined.
export function approvalPurpose(
  toolName: string,
  input: Record<string, unknown>,
): string | undefined {
  if (!PURPOSE_TOOLS.has(toolName) || typeof input.description !== 'string')
    return undefined;
  return oneLine(input.description, 100) || undefined;
}

const TOOL_KIND: Record<string, string> = {
  Bash: 'Shell command',
  Edit: 'Edit a file',
  MultiEdit: 'Edit a file',
  Write: 'Write a file',
  NotebookEdit: 'Edit a notebook',
  Read: 'Read a file',
  Grep: 'Search files',
  Glob: 'Find files',
  LS: 'List files',
  WebFetch: 'Open a web page',
  WebSearch: 'Web search',
  Agent: 'Helper agent',
  Task: 'Helper agent',
};

// A tool server's readable name. `labels` maps a server's key to its
// plugin's own name (pluginAccess.ts); without one, the key is tidied up:
// "plugin_jobagento_jobagento" reads "Jobagento".
function serverName(key: string, labels: Record<string, string>): string {
  const label = labels[key];
  if (label) return oneLine(label, 40);
  const plugin = /^plugin_([^_]+)_(.+)$/.exec(key);
  const words = (
    plugin
      ? plugin[1] === plugin[2]
        ? plugin[1]
        : `${plugin[1]} ${plugin[2]}`
      : key
  ).replace(/[_-]+/g, ' ');
  return oneLine(words.charAt(0).toUpperCase() + words.slice(1), 40);
}

function mcpTool(
  toolName: string,
  labels: Record<string, string>,
): { server: string; tool: string } | undefined {
  const match = /^mcp__(.+?)__(.+)$/.exec(toolName);
  if (!match) return undefined;
  return {
    server: serverName(match[1], labels),
    tool: oneLine(match[2].replace(/[_-]+/g, ' '), 60),
  };
}

// What the request is, in a few words: "Shell command", "Job Agento · save
// cv".
export function approvalKind(
  toolName: string,
  labels: Record<string, string> = {},
): string {
  const known = TOOL_KIND[toolName];
  if (known) return known;
  const mcp = mcpTool(toolName, labels);
  if (mcp) return `${mcp.server} · ${mcp.tool}`;
  // Another built-in tool: "ExitPlanMode" reads "Exit plan mode".
  const words = toolName
    .replace(/([a-z\d])([A-Z])/g, '$1 $2')
    .replace(/[_-]+/g, ' ')
    .toLowerCase();
  return oneLine(words.charAt(0).toUpperCase() + words.slice(1), 60);
}

// What the call may touch, from the call itself: short chips such as
// "uses the internet", or the file a file tool works on ("edits
// src/x.ts"). Empty when nothing is spotted, which never means safe.
export function approvalEffects(
  toolName: string,
  input: Record<string, unknown>,
  cwd: string,
  labels: Record<string, string> = {},
  home = os.homedir(),
): string[] {
  const found = new Set<string>();
  const first: string[] = [];
  const file = input.file_path ?? input.notebook_path ?? input.path;
  const verb = FILE_VERB[toolName];
  if (verb && typeof file === 'string' && file) {
    first.push(`${verb} ${shownPath(file, cwd, home)}`);
    if (outsideFolder(file, cwd, home)) found.add(EFFECT.outside);
  }
  if (toolName === 'Bash' && typeof input.command === 'string')
    shellEffects(input.command, cwd, home, found);
  if (input.dangerouslyDisableSandbox === true) found.add(EFFECT.noSandbox);
  if (toolName === 'WebFetch' || toolName === 'WebSearch')
    found.add(EFFECT.internet);
  const mcp = mcpTool(toolName, labels);
  if (mcp) first.push(`sends data to ${mcp.server}`);
  return [
    ...first,
    ...[...found].sort(
      (a, b) => EFFECT_ORDER.indexOf(a) - EFFECT_ORDER.indexOf(b),
    ),
  ];
}

const FILE_VERB: Record<string, string> = {
  Edit: 'edits',
  MultiEdit: 'edits',
  NotebookEdit: 'edits',
  Write: 'writes',
  Read: 'reads',
};

// A file tool's path for the chip: relative inside the folder, as given
// outside it, its end kept when long (the file name matters most). Hidden
// characters show as codes, as on the rest of the card: it is a real path.
function shownPath(file: string, cwd: string, home: string): string {
  const relative = path.relative(
    cwd,
    path.resolve(cwd, expandHome(file, home)),
  );
  const shown =
    relative && !relative.startsWith('..') && !path.isAbsolute(relative)
      ? relative
      : file;
  const flat = visible(shown.replace(/\n/g, ' '));
  const chars = Array.from(flat);
  return chars.length > 60 ? `…${chars.slice(-59).join('')}` : flat;
}

// The same test the folder lock uses (leavesDir), so the chip agrees with
// it, however the path is spelled (~, .., symlinks).
function outsideFolder(file: string, cwd: string, home: string): boolean {
  return leavesDir({ path: file }, cwd, cwd, home, null);
}

// Places a shell command may name without leaving its folder in any way
// that matters: nothing is read or kept there.
const HARMLESS_PATHS = /^\/dev\/(null|stdin|stdout|stderr|tty|fd\/\d+)$/;
// Bash's network connections: the internet, not a file.
const NETWORK_PATHS = /^\/dev\/(tcp|udp)\//;

// Words that run the program after them: "sudo rm", "xargs rm", "bash -c
// rm". Their own flags are skipped too.
const WRAPPERS = new Set([
  'env',
  'time',
  'nohup',
  'nice',
  'command',
  'exec',
  'builtin',
  'eval',
  'xargs',
  'timeout',
  'caffeinate',
  'watch',
  'stdbuf',
  'then',
  'do',
  'else',
  'if',
  'elif',
  'while',
  'until',
  '!',
  '{',
  'bash',
  'sh',
  'zsh',
  'dash',
  'ksh',
  'fish',
]);
const ADMIN_WRAPPERS = new Set(['sudo', 'doas', 'su', 'pkexec']);

const DELETERS = new Set(['rm', 'rmdir', 'unlink', 'shred', 'srm', 'trash']);
const CHANGERS = new Set([
  'mv',
  'cp',
  'mkdir',
  'touch',
  'tee',
  'ln',
  'chmod',
  'chown',
  'chgrp',
  'truncate',
  'patch',
  'dd',
  'tar',
  'unzip',
  'zip',
  'gzip',
  'gunzip',
  'install',
  'rsync',
]);
const NETWORKERS = new Set([
  'curl',
  'wget',
  'ssh',
  'scp',
  'sftp',
  'ftp',
  'rsync',
  'nc',
  'ncat',
  'netcat',
  'telnet',
  'http',
  'xh',
  'aria2c',
  'ping',
  'dig',
  'nslookup',
  'gh',
]);
// Programs that fetch what they run.
const FETCH_AND_RUN = new Set(['npx', 'pnpx', 'bunx', 'uvx']);

const GIT_INTERNET = new Set([
  'push',
  'pull',
  'fetch',
  'clone',
  'ls-remote',
  'submodule',
  'send-email',
]);
const GIT_DELETES = new Set(['clean', 'rm']);
const GIT_CHANGES = new Set([
  'add',
  'commit',
  'checkout',
  'switch',
  'reset',
  'restore',
  'merge',
  'rebase',
  'apply',
  'am',
  'stash',
  'mv',
  'cherry-pick',
  'revert',
  'pull',
  'clone',
  'init',
  'tag',
  'branch',
  'worktree',
  'submodule',
  'config',
  'gc',
  'prune',
]);
// Options of git itself that take the next word.
const GIT_VALUE_OPTIONS = new Set(['-C', '-c', '--git-dir', '--work-tree']);

// Package managers and the subcommands that install.
const INSTALLERS: Record<string, Set<string>> = {
  npm: new Set(['install', 'i', 'ci', 'add', 'update', 'up', 'upgrade']),
  pnpm: new Set(['install', 'i', 'add', 'update', 'up', 'upgrade']),
  yarn: new Set(['install', 'add', 'upgrade', 'up', '']),
  bun: new Set(['install', 'i', 'add', 'update']),
  pip: new Set(['install', 'download']),
  pip3: new Set(['install', 'download']),
  pipx: new Set(['install', 'run']),
  uv: new Set(['pip', 'add', 'sync', 'tool']),
  poetry: new Set(['add', 'install', 'update']),
  brew: new Set(['install', 'upgrade', 'reinstall', 'tap']),
  apt: new Set(['install', 'upgrade']),
  'apt-get': new Set(['install', 'upgrade']),
  dnf: new Set(['install', 'upgrade']),
  yum: new Set(['install', 'update']),
  port: new Set(['install', 'upgrade']),
  snap: new Set(['install']),
  cargo: new Set(['install', 'add', 'fetch', 'update']),
  gem: new Set(['install', 'update']),
  go: new Set(['install', 'get']),
  composer: new Set(['install', 'require', 'update']),
  conda: new Set(['install', 'update', 'create']),
  bundle: new Set(['install', 'update', '']),
  deno: new Set(['install', 'add']),
};
const UNINSTALL = new Set(['uninstall', 'remove', 'rm', 'un', 'r']);

// A shell command's effects, added to `found`. The whole text is read:
// every part of a chain (&&, ;, |, $( ), backticks) and heredoc bodies too,
// since a heredoc can feed a shell ("bash <<EOF").
function shellEffects(
  command: string,
  cwd: string,
  home: string,
  found: Set<string>,
): void {
  // Quotes and backslashes are dropped, as the shell drops them: "bash -c
  // 'rm x'" reads as "bash -c rm x", and "\rm" or "r\m" (the usual way past
  // an alias) still reads as rm. Dropping too much can only add a chip.
  const text = command
    .replace(/\\\r?\n/g, ' ')
    .replace(/\\(.)/g, '$1')
    .replace(/['"]/g, '');
  // A web address, or bash's own network paths (/dev/tcp/host/port).
  if (/\b(https?|ftp|sftp|ssh|wss?):\/\/|\/dev\/(tcp|udp)\//i.test(text))
    found.add(EFFECT.internet);
  // Each path is looked up on disk, in the app's main process: stop once
  // one leads out, and after enough of them (a long heredoc).
  let checks = 200;
  const leads = (word: string) =>
    !found.has(EFFECT.outside) && checks-- > 0 && namesOutside(word, cwd, home);
  for (const target of redirectTargets(text)) {
    if (NETWORK_PATHS.test(target)) continue;
    found.add(EFFECT.changes);
    if (leads(target)) found.add(EFFECT.outside);
  }
  for (const part of text.split(/\|\||&&|\$\(|[;|&\n()`]/)) {
    const words = part.trim().split(/\s+/).filter(Boolean);
    const at = programAt(words, found);
    if (at >= words.length) continue;
    if (words.slice(at + 1).some(leads)) found.add(EFFECT.outside);
    programEffects(words.slice(at), found);
  }
}

// Where in `words` the program that runs is, past variable settings and
// wrappers (sudo marks the command as admin).
function programAt(words: string[], found: Set<string>): number {
  let i = 0;
  while (i < words.length) {
    const word = words[i];
    const name = path.basename(word);
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(word)) i++;
    else if (ADMIN_WRAPPERS.has(name) || WRAPPERS.has(name)) {
      if (ADMIN_WRAPPERS.has(name)) found.add(EFFECT.admin);
      i++;
      // Its flags ("sudo -n", "bash -c", "xargs -0"), and a duration
      // ("timeout 5").
      while (
        i < words.length &&
        (words[i].startsWith('-') || /^\d+[smhd]?$/.test(words[i]))
      ) {
        if (/^-[ugCDhp]$/.test(words[i]) && ADMIN_WRAPPERS.has(name)) i++;
        i++;
      }
    } else break;
  }
  return i;
}

// The effects of one program and its words.
function programEffects(words: string[], found: Set<string>): void {
  const program = path.basename(words[0]);
  const args = words.slice(1);
  if (DELETERS.has(program)) found.add(EFFECT.deletes);
  if (CHANGERS.has(program)) found.add(EFFECT.changes);
  if (NETWORKERS.has(program)) found.add(EFFECT.internet);
  if (FETCH_AND_RUN.has(program)) found.add(EFFECT.internet);
  if (program === 'wget' || program === 'scp') found.add(EFFECT.changes);
  if (
    program === 'curl' &&
    args.some(
      (a) => /^-[a-zA-Z]*[oO]/.test(a) || /^--(output|remote-name)/.test(a),
    )
  )
    found.add(EFFECT.changes);
  if (
    ['sed', 'perl', 'ruby'].includes(program) &&
    args.some((a) => /^-[a-zA-Z]*i/.test(a) || a.startsWith('--in-place'))
  )
    found.add(EFFECT.changes);
  if (program === 'find') {
    if (args.includes('-delete')) found.add(EFFECT.deletes);
    const exec = args.findIndex((a) => /^-(exec|execdir|ok|okdir)$/.test(a));
    if (exec >= 0 && exec + 1 < args.length)
      programEffects(args.slice(exec + 1), found);
  }
  if (program === 'git') gitEffects(args, found);
  // "python -m pip install x" is pip.
  if (/^python[\d.]*$/.test(program) && args[0] === '-m' && args[1])
    return programEffects(args.slice(1), found);
  const installs = INSTALLERS[program];
  if (!installs) return;
  const subs = subcommands(args);
  // "yarn workspace web add x" runs "yarn add x" in one workspace.
  if (program === 'yarn' && subs.at(-1) === 'workspace') {
    const at = args.indexOf('workspace');
    return programEffects([program, ...args.slice(at + 2)], found);
  }
  if (subs.some((sub) => installs.has(sub))) {
    found.add(EFFECT.installs);
    found.add(EFFECT.internet);
  } else if (subs.some((sub) => UNINSTALL.has(sub))) found.add(EFFECT.changes);
  else if (subs.includes('publish')) found.add(EFFECT.internet);
  // "npm exec", "pnpm dlx": fetch a package and run it.
  else if (
    subs.some((sub) => sub === 'exec' || sub === 'dlx') &&
    ['npm', 'pnpm', 'yarn'].includes(program)
  )
    found.add(EFFECT.internet);
}

// The words that may be a package manager's subcommand. A word right after
// an option may be that option's value ("pnpm --filter web add", "npm
// --prefix sub install"), so the next word is a candidate too, until one
// stands clear of an option. "" means none came, as in a bare "yarn".
function subcommands(args: string[]): string[] {
  const subs: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i].startsWith('-')) continue;
    subs.push(args[i]);
    const before = args[i - 1];
    if (!before?.startsWith('-') || before.includes('=')) return subs;
  }
  subs.push('');
  return subs;
}

function gitEffects(args: string[], found: Set<string>): void {
  let i = 0;
  while (i < args.length && args[i].startsWith('-'))
    i += GIT_VALUE_OPTIONS.has(args[i]) ? 2 : 1;
  const sub = args[i] ?? '';
  if (GIT_INTERNET.has(sub)) found.add(EFFECT.internet);
  if (GIT_DELETES.has(sub)) found.add(EFFECT.deletes);
  if (GIT_CHANGES.has(sub)) found.add(EFFECT.changes);
}

// Where output is written: "> file", ">> file", "&> file", "2> file", ">|
// file" (overwrites even with noclobber set). Not a copy of another output
// ("2>&1", ">&2"), the null device, "<<" (a heredoc) or an arrow ("=>",
// "->").
function redirectTargets(text: string): string[] {
  const targets: string[] = [];
  for (const match of text.matchAll(
    /(\d*|&)>(?:>|\|)?(?!&|\()\s*([^\s;&|<>()]*)/g,
  )) {
    const before = text[(match.index ?? 0) - 1];
    if (match[1] === '' && (before === '=' || before === '-')) continue;
    const target = match[2];
    if (!target || HARMLESS_PATHS.test(target)) continue;
    targets.push(target);
  }
  return targets;
}

const MAX_LOOKUP = 400;

// True if a word of a command is a path that leads outside the folder:
// absolute, from home (~ or $HOME), or climbing out with "..". "--out=/x"
// counts by its value.
function namesOutside(word: string, cwd: string, home: string): boolean {
  let value = word.replace(/^[<>\d&]+/, '');
  if (value.startsWith('-') && value.includes('='))
    value = value.slice(value.indexOf('=') + 1);
  value = value.replace(/^\$\{?HOME\}?(?=\/|$)/, home);
  if (!/^(\/|~)/.test(value) && !/(^|\/)\.\.(\/|$)/.test(value)) return false;
  if (HARMLESS_PATHS.test(value) || NETWORK_PATHS.test(value)) return false;
  // A path that doesn't exist is looked up one folder at a time, each step
  // resolving the whole string, in the main process. A very long one is
  // flagged without touching the disk, so a huge command can't freeze the
  // app; at worst that adds a chip.
  if (value.length > MAX_LOOKUP) return true;
  return outsideFolder(value, cwd, home);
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
// "VO-Sandbox" and "vosandbox" are the same), and with number words as
// digits: Parakeet writes "billing two" where Whisper wrote "billing 2".
const NUMBER_WORDS: Record<string, string> = {
  one: '1',
  two: '2',
  three: '3',
  four: '4',
  five: '5',
  six: '6',
  seven: '7',
  eight: '8',
  nine: '9',
};

export function projectKey(name: string): string {
  return name
    .toLowerCase()
    .replace(
      /\b(one|two|three|four|five|six|seven|eight|nine)\b/g,
      (word) => NUMBER_WORDS[word],
    )
    .replace(/[^a-z0-9]+/g, '');
}

// The ways a spoken name may be meant: "the billing agent back" may be
// "billing", "the billing agent", "billing agent back"… ("back" in "switch
// billing back to manual" is not part of the name, nor "chat" in "the
// jobagento chat"). forModes: a mode command, where the app's name for a
// lead counts too ("the vo sandbox mini boss"). Only there: it adds no new
// way to word an answer to a request.
function nameForms(spoken: string, forModes = false): string[] {
  const role = forModes
    ? / (agent|agents|lead|mini ?boss|project|chat)$/
    : / (agent|agents|lead|project|chat)$/;
  const forms = new Set<string>();
  for (const the of [false, true])
    for (const back of [false, true])
      for (const agent of [false, true]) {
        let name = spoken;
        if (the) name = name.replace(/^the /, '');
        if (back) name = name.replace(/ back$/, '');
        if (agent) name = name.replace(role, '');
        forms.add(name);
      }
  return [...forms];
}

// The project a spoken name means. Every reading of it must agree: with
// agents "web" and "web-project", "the web project" names no one.
function matchProject(
  spoken: string,
  projects: string[],
  forModes = false,
): string | undefined {
  const exact = (name: string) => {
    const key = projectKey(name);
    const found = key ? projects.filter((p) => projectKey(p) === key) : [];
    return found.length === 1 ? found[0] : undefined;
  };
  const found = new Set(
    nameForms(spoken, forModes)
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
  for (let text = words; ;) {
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
  if (
    spoken.startsWith('the ') &&
    !/ (agents?|lead|mini ?boss)( back)?$/.test(spoken)
  )
    return undefined;
  const entries = Object.entries(names);
  const found = new Set(
    nameForms(spoken, true).flatMap((form) => {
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
  const project = matchProject(spoken, projects, true);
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
