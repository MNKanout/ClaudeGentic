// Each chat's history, kept so it outlasts its lead's session and the app:
// the thread the chat pane shows, and the Claude session to pick up again.
//
//   ~/.claude/claudegentic/.history/<chat folder name>.json
//
// With the chats, as the user asked, but never inside a chat's own folder:
// that folder is its agent's workspace, so an agent (or a tool call a web
// page talked it into) could edit the file there and forge lines, such as
// words the user never said. ".history" can never be a chat's folder (a
// chat's name starts with a letter or digit, chats.ts), and agents can't
// reach it: their sandbox writes only in their own folder, and the guard
// hook refuses any file tool's path outside it (agentManager.ts).
//
// The file is data, shown as plain text and never trusted to approve or
// run anything. It holds what the chat pane shows (already cut short, no
// tool outputs, nothing of a tool server's settings) and the session id.
import { randomUUID } from 'node:crypto';
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import {
  ACTIVITY_KINDS,
  type ActivityEntry,
  type ActivityKind,
} from '../shared/types';
import { chatsRoot, isChatSlug } from './chats';
import { visible } from './permissions';
import { LOCAL_MODEL_ID } from './sdk';

export const HISTORY_FOLDER = '.history';

// What a chat keeps of its lead.
export type KeptThread = {
  // The Claude session its conversation is in, to resume.
  sessionId?: string;
  // The local model that conversation ran on (none: Claude): it is resumed
  // only on the same one.
  local?: string;
  // The lead's made-up name and its task's title, as its card showed them.
  name?: string;
  title?: string;
  activity: ActivityEntry[];
};

// As many lines as the chat pane keeps (agentManager.ts), and a size the
// file never grows past: the oldest lines go first.
const MAX_ENTRIES = 200;
export const MAX_HISTORY_BYTES = 1024 * 1024;
// No line is longer than the thread keeps it: the agent's own words up to
// 8000 characters, every other line 300 (agentManager.ts).
const MAX_ANSWER = 8000;
const MAX_LINE = 300;
const MAX_NAME = 40;
const MAX_TITLE = 80;
// Saves wait this long, so a busy agent writes the file once, not per line.
const SAVE_DELAY_MS = 500;

// Claude Code's session ids are UUIDs. Anything else is never passed on as
// the session to resume (it becomes an argument of the Claude Code program).
const SESSION_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isSessionId = (value: unknown): value is string =>
  typeof value === 'string' && SESSION_ID.test(value);
const isLocalModelId = (value: unknown): value is string =>
  typeof value === 'string' && LOCAL_MODEL_ID.test(value);

export class ChatHistory {
  // Saves not written yet, by chat.
  private pending = new Map<
    string,
    { thread: KeptThread; timer: ReturnType<typeof setTimeout> }
  >();

  // base: the chats folder (tests pass their own).
  constructor(
    private base: () => string = () => chatsRoot(),
    private delayMs = SAVE_DELAY_MS,
  ) {}

  // A chat's kept thread, checked line by line; undefined if it has none or
  // the file isn't one the app wrote (not JSON, too large, not a file).
  load(slug: string): KeptThread | undefined {
    if (!isChatSlug(slug)) return undefined;
    const waiting = this.pending.get(slug);
    if (waiting) return waiting.thread;
    let fd: number | undefined;
    try {
      const dir = this.folder(false);
      if (!dir) return undefined;
      // Never through a link.
      fd = openSync(
        path.join(dir, `${slug}.json`),
        constants.O_RDONLY | constants.O_NOFOLLOW,
      );
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.size > MAX_HISTORY_BYTES) return undefined;
      return parseThread(JSON.parse(readFileSync(fd, 'utf8')));
    } catch {
      return undefined;
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  }

  // Keep a chat's thread: written a moment later (flush writes it now).
  save(slug: string, thread: KeptThread): void {
    if (!isChatSlug(slug)) return;
    const waiting = this.pending.get(slug);
    if (waiting) {
      waiting.thread = thread;
      return;
    }
    const timer = setTimeout(() => this.write(slug), this.delayMs);
    timer.unref?.();
    this.pending.set(slug, { thread, timer });
  }

  // Write every save still waiting (the app is quitting or restarting).
  flush(): void {
    for (const slug of this.pending.keys()) this.write(slug);
  }

  // A chat removed from the sidebar: its history goes with it, including a
  // save still waiting.
  remove(slug: string): void {
    if (!isChatSlug(slug)) return;
    const waiting = this.pending.get(slug);
    if (waiting) clearTimeout(waiting.timer);
    this.pending.delete(slug);
    try {
      const dir = this.folder(false);
      if (dir) unlinkSync(path.join(dir, `${slug}.json`));
    } catch {
      // Nothing kept, or nothing to remove.
    }
  }

  private write(slug: string): void {
    const waiting = this.pending.get(slug);
    if (!waiting) return;
    clearTimeout(waiting.timer);
    this.pending.delete(slug);
    let temp: string | undefined;
    try {
      const dir = this.folder(true);
      if (!dir) return;
      // A new file next to it, then renamed over it: the history is never
      // half written, and a link in its place is replaced, not followed.
      temp = path.join(dir, `.${slug}.${process.pid}.${randomUUID()}.tmp`);
      writeFileSync(temp, serialize(waiting.thread), {
        mode: 0o600,
        flag: 'wx',
      });
      renameSync(temp, path.join(dir, `${slug}.json`));
      temp = undefined;
    } catch {
      // Not kept this time (a full disk, say): the chat still shows it, and
      // the next save tries again.
    } finally {
      if (temp)
        try {
          unlinkSync(temp);
        } catch {
          // Already gone.
        }
    }
  }

  // The history folder, inside the chats folder: both plain folders, not
  // links. create: make it (only the owner can open it) if it's missing.
  // Undefined if there is none yet.
  private folder(create: boolean): string | undefined {
    const base = this.base();
    const baseStat = lstatSync(base);
    if (baseStat.isSymbolicLink() || !baseStat.isDirectory())
      throw new Error(`${base} isn't a plain folder.`);
    const dir = path.join(base, HISTORY_FOLDER);
    if (!existsSync(dir)) {
      if (!create) return undefined;
      mkdirSync(dir, { mode: 0o700 });
    }
    const stat = lstatSync(dir);
    if (stat.isSymbolicLink() || !stat.isDirectory())
      throw new Error(`${dir} isn't a plain folder.`);
    if (path.dirname(realpathSync(dir)) !== realpathSync(base))
      throw new Error(`${dir} leads somewhere else.`);
    return dir;
  }
}

// The file: the newest lines that fit in the size limit.
function serialize(thread: KeptThread): string {
  const head = {
    version: 1,
    ...(isSessionId(thread.sessionId) ? { sessionId: thread.sessionId } : {}),
    ...(isLocalModelId(thread.local) ? { local: thread.local } : {}),
    ...(thread.name ? { name: thread.name } : {}),
    ...(thread.title ? { title: thread.title } : {}),
  };
  const start = JSON.stringify(head).slice(0, -1);
  const lines = thread.activity
    .slice(-MAX_ENTRIES)
    .map((e) => JSON.stringify({ time: e.time, kind: e.kind, text: e.text }));
  let size =
    Buffer.byteLength(start) +
    Buffer.byteLength(',"activity":[]}') +
    lines.reduce((sum, line) => sum + Buffer.byteLength(line) + 1, 0);
  let first = 0;
  while (size > MAX_HISTORY_BYTES && first < lines.length)
    size -= Buffer.byteLength(lines[first++]) + 1;
  return `${start},"activity":[${lines.slice(first).join(',')}]}`;
}

// What a kept file says, line by line: anything that isn't what the app
// writes is left out, and every text is cut and escaped as the thread does.
export function parseThread(raw: unknown): KeptThread | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const data = raw as Record<string, unknown>;
  if (data.version !== 1 || !Array.isArray(data.activity)) return undefined;
  const activity: ActivityEntry[] = [];
  for (const item of data.activity.slice(-MAX_ENTRIES)) {
    const entry = parseEntry(item);
    if (entry) activity.push(entry);
  }
  const name = shortText(data.name, MAX_NAME);
  const title = shortText(data.title, MAX_TITLE);
  return {
    ...(isSessionId(data.sessionId) ? { sessionId: data.sessionId } : {}),
    ...(isLocalModelId(data.local) ? { local: data.local } : {}),
    ...(name ? { name } : {}),
    ...(title ? { title } : {}),
    activity,
  };
}

function parseEntry(item: unknown): ActivityEntry | undefined {
  if (!item || typeof item !== 'object') return undefined;
  const { time, kind, text } = item as Record<string, unknown>;
  if (typeof time !== 'number' || !Number.isFinite(time) || time <= 0)
    return undefined;
  if (!(ACTIVITY_KINDS as readonly unknown[]).includes(kind)) return undefined;
  const long = kind === 'agent' || kind === 'result';
  const clean = shortText(text, long ? MAX_ANSWER : MAX_LINE, long);
  if (!clean) return undefined;
  return { time, kind: kind as ActivityKind, text: clean };
}

// Text cut to `max` characters, hidden characters made visible. Only the
// agent's own words keep their line breaks.
function shortText(
  value: unknown,
  max: number,
  lines = false,
): string | undefined {
  if (typeof value !== 'string') return undefined;
  const text = lines ? value.trim() : value.replace(/\s+/g, ' ').trim();
  if (!text) return undefined;
  return visible(text.length > max ? `${text.slice(0, max - 1)}…` : text);
}
