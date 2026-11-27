// The app was called Voice Orchestrator; it is ClaudeGentic now. Its folders
// move with the name, once, at startup, before anything reads them:
//
//   ~/.voice-orchestrator          → ~/.claudegentic          (config, logins)
//   ~/.claude/voice-orchestrator   → ~/.claude/claudegentic   (chats)
//   ~/Library/Application Support/Voice Orchestrator → …/ClaudeGentic
//                                                    (Electron's own data)
//
// A folder moves only when the new one isn't there yet and the old one is a
// plain folder (not a link) of this user, so nothing is ever merged into a
// folder that exists, and nothing is deleted. If a move fails, the old
// folder stays as it was and the app starts with the new, empty one.
//
// Then what still names the old places is pointed at the new ones: the
// chats in config.json, the folders Claude Code keeps each chat's
// conversations in (so a chat still resumes) and the CLAUDE.md link. These
// steps run at every start, not only right after a move, so a crash in
// between heals on the next start; each one changes nothing the second time.
// The chats' kept histories (chatHistory.ts) hold no paths: only a session
// id, names and lines of text, so they need nothing.
import {
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmdirSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import type { Stats } from 'node:fs';
import path from 'node:path';
import { CHATS_FOLDER, OLD_CHATS_FOLDER, isChatSlug } from './chats';
import { claudeDataDir, configDir, oldConfigDir } from './config';

// Electron's data folder (userData) is named after the product name.
export const OLD_USER_DATA_FOLDER = 'Voice Orchestrator';

type Log = (line: string) => void;

export type RenameOptions = {
  home: string;
  // Electron's folder for apps' data (~/Library/Application Support) and
  // this app's userData folder in it, as Electron names it now. Left out,
  // that folder isn't moved.
  appData?: string;
  userData?: string;
  // Automated tests never move or change anything of the user's.
  testMode: boolean;
  log?: Log;
};

export function moveToNewName(options: RenameOptions): void {
  if (options.testMode) return;
  const { home, appData, userData } = options;
  const log = options.log ?? ((line: string) => console.warn(line));
  const oldApp = oldConfigDir(home);
  const newApp = configDir(home);
  const oldChats = path.join(home, '.claude', OLD_CHATS_FOLDER);
  const newChats = path.join(home, '.claude', CHATS_FOLDER);

  moveFolder(oldApp, newApp, log);
  moveFolder(oldChats, newChats, log);
  // Electron makes its (empty) userData folder before this code runs, so
  // an empty one there is taken as not there yet.
  if (appData && userData)
    moveFolder(path.join(appData, OLD_USER_DATA_FOLDER), userData, log, {
      emptyIsNew: true,
    });

  const claudeDir = claudeDataDir(newApp);
  // Only once the chats really are in the new folder: if the old one is
  // still there (it couldn't move, or a new one was there already), the
  // chats' paths and conversations keep naming it. Pointing them at a new
  // folder that holds other chats would open the wrong one.
  if (gone(oldChats)) {
    rewriteChatPaths(path.join(newApp, 'config.json'), oldChats, newChats, log);
    moveClaudeSessions(claudeDir, oldChats, newChats, log);
  }
  repointLink(
    path.join(claudeDir, 'CLAUDE.md'),
    [
      [oldApp, newApp],
      [oldChats, newChats],
    ],
    log,
  );
}

// Move `from` to `to`: only when nothing is at `to` and `from` is a plain
// folder (not a link) owned by this user. True if it moved. With
// emptyIsNew, an empty plain folder at `to` counts as nothing there: it is
// removed first (rmdir only ever removes an empty folder).
export function moveFolder(
  from: string,
  to: string,
  log: Log,
  { emptyIsNew = false }: { emptyIsNew?: boolean } = {},
): boolean {
  let removedEmpty = false;
  try {
    const there = lstatSync(to);
    if (!emptyIsNew || !isEmptyPlainFolder(to, there)) return false; // never merge
    if (!isPlainOwnFolder(from)) return false;
    rmdirSync(to);
    removedEmpty = true;
  } catch (err) {
    if (code(err) !== 'ENOENT') {
      log(`Not moving ${from}: ${to} can't be checked (${message(err)}).`);
      return false;
    }
  }
  let stat;
  try {
    stat = lstatSync(from);
  } catch {
    return false; // nothing to move
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    log(`Not moving ${from}: it isn't a plain folder.`);
    return false;
  }
  const uid = process.getuid?.();
  if (uid !== undefined && stat.uid !== uid) {
    log(`Not moving ${from}: it belongs to another user.`);
    return false;
  }
  try {
    renameSync(from, to);
    return true;
  } catch (err) {
    log(`Could not move ${from} to ${to}: ${message(err)}`);
    // The empty folder Electron made is put back for it.
    if (removedEmpty) {
      try {
        mkdirSync(to);
      } catch {
        // Electron makes what it needs as it goes.
      }
    }
    return false;
  }
}

// The chats in config.json keep their folder's absolute path: those inside
// the old chats folder now name the new one. Only `path` of a project entry
// changes; the rest of the file is kept as it is (it isn't checked here, so
// a file the schema would upgrade or refuse is left to loadConfig). A file
// that isn't JSON is left alone.
export function rewriteChatPaths(
  file: string,
  oldRoot: string,
  newRoot: string,
  log: Log,
): boolean {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return false; // no config yet, or one loadConfig reports
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const projects = (raw as Record<string, unknown>).projects;
  if (!Array.isArray(projects)) return false;
  let changed = false;
  for (const entry of projects) {
    if (!entry || typeof entry !== 'object') continue;
    const project = entry as Record<string, unknown>;
    const moved = movedPath(project.path, oldRoot, newRoot);
    if (moved === undefined) continue;
    project.path = moved;
    changed = true;
  }
  if (!changed) return false;
  // As saveConfig writes it: a new file renamed into place.
  const temp = `${file}.${process.pid}.tmp`;
  try {
    writeFileSync(temp, `${JSON.stringify(raw, null, 2)}\n`, { mode: 0o600 });
    renameSync(temp, file);
    return true;
  } catch (err) {
    log(`Could not update the chats' folders in ${file}: ${message(err)}`);
    try {
      unlinkSync(temp);
    } catch {
      // Never written.
    }
    return false;
  }
}

// Claude Code keeps an agent's conversations in
// <its Claude folder>/projects/<the agent's folder, every character that
// isn't a letter or digit made a dash>. A chat moved with the chats folder,
// so its conversations move to the folder its new path names: resuming it
// finds them. Every chat folder counts, also one removed from the sidebar
// (its folder is kept, and so are its conversations). Their files still
// name the old folder inside; Claude Code doesn't need it to match.
export function moveClaudeSessions(
  claudeDir: string,
  oldRoot: string,
  newRoot: string,
  log: Log,
): void {
  let slugs: string[];
  try {
    slugs = readdirSync(newRoot).filter(isChatSlug);
  } catch {
    return; // no chats
  }
  const projects = path.join(claudeDir, 'projects');
  // Agents run in the chat folder's real path (chatFolder), so Claude Code
  // named the folder after that, and ~/.claude may be a link (to a dotfiles
  // folder, say). Both chats folders sit in it: each spelling of their
  // place is tried, and one with nothing there moves nothing.
  const parent = path.dirname(newRoot);
  const pairs: [string, string][] = [[oldRoot, newRoot]];
  try {
    const real = realpathSync(parent);
    if (real !== parent && path.dirname(oldRoot) === parent)
      pairs.push([
        path.join(real, path.basename(oldRoot)),
        path.join(real, path.basename(newRoot)),
      ]);
  } catch {
    // Not there: only the path as given.
  }
  for (const slug of slugs)
    for (const [from, to] of pairs)
      moveFolder(
        path.join(projects, claudeProjectName(path.join(from, slug))),
        path.join(projects, claudeProjectName(path.join(to, slug))),
        log,
      );
}

export function claudeProjectName(dir: string): string {
  return dir.replace(/[^a-zA-Z0-9]/g, '-');
}

// A link that leads into one of the old folders leads into the new one
// instead. The CLAUDE.md link (config.ts) leads to ~/.claude/CLAUDE.md,
// which the rename doesn't move, so it is normally left as it is.
export function repointLink(
  link: string,
  moves: [from: string, to: string][],
  log: Log,
): void {
  let target: string;
  try {
    if (!lstatSync(link).isSymbolicLink()) return;
    target = readlinkSync(link);
  } catch {
    return; // no link
  }
  for (const [from, to] of moves) {
    const moved = movedPath(target, from, to);
    if (moved === undefined) continue;
    try {
      unlinkSync(link);
      symlinkSync(moved, link);
    } catch (err) {
      log(`Could not point ${link} to ${moved}: ${message(err)}`);
    }
    return;
  }
}

// `value` with the folder `from` it is in (or is) replaced by `to`, or
// undefined when it isn't in `from`.
function movedPath(
  value: unknown,
  from: string,
  to: string,
): string | undefined {
  if (typeof value !== 'string') return undefined;
  if (value === from) return to;
  if (value.startsWith(`${from}${path.sep}`))
    return `${to}${value.slice(from.length)}`;
  return undefined;
}

// Nothing at `p` (a folder that can't be checked counts as there).
function gone(p: string): boolean {
  try {
    lstatSync(p);
    return false;
  } catch (err) {
    return code(err) === 'ENOENT';
  }
}

function isEmptyPlainFolder(dir: string, stat: Stats): boolean {
  try {
    return (
      !stat.isSymbolicLink() &&
      stat.isDirectory() &&
      readdirSync(dir).length === 0
    );
  } catch {
    return false;
  }
}

// `from` is a plain folder (not a link) of this user, worth moving.
function isPlainOwnFolder(from: string): boolean {
  try {
    const stat = lstatSync(from);
    const uid = process.getuid?.();
    return (
      !stat.isSymbolicLink() &&
      stat.isDirectory() &&
      (uid === undefined || stat.uid === uid)
    );
  } catch {
    return false;
  }
}

function code(err: unknown): string | undefined {
  return (err as NodeJS.ErrnoException | undefined)?.code;
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
