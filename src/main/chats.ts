// Chats: agents that aren't tied to a project the user added, for a plugin
// such as JobAgento or anything else. Each chat still gets a folder of its
// own, made by the app, and its agents are locked in it like in a project:
//
//   ~/.claude/claudegentic/<plugin name>   (JobAgento: .../jobagento)
//   ~/.claude/claudegentic/chat, chat-2…   (a chat without a plugin)
//
// Only the app makes these folders, and only exactly one level inside that
// one: a user-added project may still never be in or around ~/.claude
// (checkProjectFolder). Every agent start checks the folder again.
import { existsSync, lstatSync, mkdirSync, realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ProjectSetting } from './projects';

// The folder all chats live in, inside ~/.claude. One name, here only, so
// it can be renamed with the app.
export const CHATS_FOLDER = 'claudegentic';
// Its name from when the app was called Voice Orchestrator: startup moves
// that folder to the new name once (appRename.ts).
export const OLD_CHATS_FOLDER = 'voice-orchestrator';

let root: string | undefined;

// Where chats live: ~/.claude/claudegentic (automated tests use their
// own folder).
export function chatsRoot(home = os.homedir()): string {
  return root ?? path.join(home, '.claude', CHATS_FOLDER);
}

export function setChatsRootForTests(dir: string | undefined): void {
  root = dir;
}

// A chat folder's name: lower-case letters, digits and dashes.
const SLUG = /^[a-z0-9][a-z0-9-]{0,62}$/;

export const isChatSlug = (name: string) => SLUG.test(name);

// The name of a chat's folder (its slug), if `dir` is one exactly one level
// inside the chats folder: what its kept history is named after
// (chatHistory.ts).
export function chatSlugOf(
  dir: string,
  base = chatsRoot(),
): string | undefined {
  const slug = path.basename(dir);
  return path.dirname(dir) === base && SLUG.test(slug) ? slug : undefined;
}

export function chatSlug(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 63);
  return SLUG.test(slug) ? slug : 'chat';
}

// The folder of a chat, as an agent may run in it, checked at every start:
// a real folder (not a link), exactly one level inside the chats folder,
// which is a real folder too. Throws otherwise.
export function chatFolder(dir: string, base = chatsRoot()): string {
  const problem = chatProblem(dir, base);
  if (problem) throw new Error(`This chat's folder can't be used: ${problem}`);
  return realpathSync(dir);
}

function chatProblem(dir: string, base: string): string | undefined {
  let baseStat;
  try {
    baseStat = lstatSync(base);
  } catch {
    return `${base} doesn't exist.`;
  }
  if (baseStat.isSymbolicLink() || !baseStat.isDirectory())
    return `${base} isn't a plain folder.`;
  if (!SLUG.test(path.basename(dir)) || path.dirname(dir) !== base)
    return `${dir} isn't a chat folder.`;
  let dirStat;
  try {
    dirStat = lstatSync(dir);
  } catch {
    return `${dir} doesn't exist.`;
  }
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory())
    return `${dir} isn't a plain folder.`;
  if (path.dirname(realpathSync(dir)) !== realpathSync(base))
    return `${dir} leads somewhere else.`;
  return undefined;
}

// Make a chat's folder (and the chats folder), or use the one already
// there from before. Returns its path.
export function makeChatFolder(slug: string, base = chatsRoot()): string {
  if (!SLUG.test(slug)) throw new Error(`${slug} isn't a chat folder name.`);
  if (!existsSync(base)) mkdirSync(base, { recursive: true, mode: 0o700 });
  const dir = path.join(base, slug);
  if (!existsSync(dir)) mkdirSync(dir, { mode: 0o700 });
  chatFolder(dir, base);
  return dir;
}

export type ChatPlugin = { id: string; name: string; displayName: string };

// A chat as the config keeps it (among the projects, marked).
export type ChatSetting = {
  path: string;
  chat: true;
  name: string;
  plugin?: string;
};

// The chat to use for `plugin` (its own chat, made once and kept), or a new
// chat without a plugin. `existing` is the config's project list (chats are
// kept there, marked). Returns the chat's folder, and the setting to add
// when the chat is new.
export function chatFor(
  existing: ProjectSetting[],
  plugin: ChatPlugin | undefined,
  base = chatsRoot(),
): { path: string; added?: ChatSetting } {
  const chats = existing.filter((p) => p.chat);
  if (plugin) {
    const known = chats.find((c) => c.plugin === plugin.id);
    if (known) return { path: known.path };
  }
  const taken = new Set(chats.map((c) => path.basename(c.path)));
  const names = new Set(chats.map((c) => (c.name ?? '').toLowerCase()));
  const first = plugin ? chatSlug(plugin.name) : 'chat';
  const title = plugin ? plugin.displayName : 'Chat';
  let slug = first;
  let label = title;
  for (let n = 2; taken.has(slug) || names.has(label.toLowerCase()); n++) {
    slug = `${first}-${n}`;
    label = `${title} ${n}`;
  }
  const dir = makeChatFolder(slug, base);
  return {
    path: dir,
    added: {
      path: dir,
      chat: true,
      name: label,
      ...(plugin ? { plugin: plugin.id } : {}),
    },
  };
}
