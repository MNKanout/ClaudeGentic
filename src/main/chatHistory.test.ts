import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ActivityEntry } from '../shared/types';
import {
  ChatHistory,
  HISTORY_FOLDER,
  MAX_HISTORY_BYTES,
  type KeptThread,
  parseThread,
} from './chatHistory';
import { chatSlugOf } from './chats';

const SESSION = '0b6f6a5e-8a4f-4c1e-9d2a-6f1e2b3c4d5e';

let base: string;
let history: ChatHistory;
const file = (slug: string) => path.join(base, HISTORY_FOLDER, `${slug}.json`);

beforeEach(() => {
  const home = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'vo-hist-')));
  base = path.join(home, 'claudegentic');
  mkdirSync(path.join(base, 'chat'), { recursive: true });
  history = new ChatHistory(() => base);
});

afterEach(() => {
  vi.useRealTimers();
  rmSync(path.dirname(base), { recursive: true, force: true });
});

const thread = (activity: ActivityEntry[], extra = {}): KeptThread => ({
  sessionId: SESSION,
  name: 'Whirly',
  title: 'Find me a job',
  activity,
  ...extra,
});

describe('ChatHistory', () => {
  it('keeps a thread next to the chats, never in a chat folder, owner-only', () => {
    history.save(
      'chat',
      thread([
        { time: 1, kind: 'you', text: 'Task: find jobs' },
        { time: 2, kind: 'agent', text: 'Found three.\nHere they are.' },
        { time: 3, kind: 'tool', text: 'WebFetch: https://example.com' },
        { time: 4, kind: 'note', text: 'Helper started: search' },
      ]),
    );
    history.flush();

    expect(existsSync(path.join(base, 'chat', 'history.json'))).toBe(false);
    expect(statSync(path.join(base, HISTORY_FOLDER)).mode & 0o777).toBe(0o700);
    expect(statSync(file('chat')).mode & 0o777).toBe(0o600);
    // Written whole and renamed into place: no half-written file is left.
    expect(readdirSync(path.join(base, HISTORY_FOLDER))).toEqual(['chat.json']);

    const fresh = new ChatHistory(() => base);
    expect(fresh.load('chat')).toEqual(
      thread([
        { time: 1, kind: 'you', text: 'Task: find jobs' },
        { time: 2, kind: 'agent', text: 'Found three.\nHere they are.' },
        { time: 3, kind: 'tool', text: 'WebFetch: https://example.com' },
        { time: 4, kind: 'note', text: 'Helper started: search' },
      ]),
    );
  });

  it('writes a moment later, once, with the latest thread', () => {
    vi.useFakeTimers();
    history.save('chat', thread([{ time: 1, kind: 'you', text: 'one' }]));
    history.save(
      'chat',
      thread([
        { time: 1, kind: 'you', text: 'one' },
        { time: 2, kind: 'agent', text: 'two' },
      ]),
    );
    expect(existsSync(file('chat'))).toBe(false);
    // What waits is what a load sees.
    expect(history.load('chat')?.activity).toHaveLength(2);

    vi.advanceTimersByTime(1000);
    expect(
      new ChatHistory(() => base).load('chat')?.activity.map((e) => e.text),
    ).toEqual(['one', 'two']);
  });

  it('has nothing for a chat it never kept, or a name that is no chat', () => {
    expect(history.load('chat')).toBeUndefined();
    expect(history.load('../config')).toBeUndefined();
    history.save('../config', thread([{ time: 1, kind: 'you', text: 'x' }]));
    history.flush();
    expect(existsSync(path.join(base, HISTORY_FOLDER))).toBe(false);
  });

  it('ignores a corrupt or oversized file, and the next save replaces it', () => {
    mkdirSync(path.join(base, HISTORY_FOLDER));
    writeFileSync(file('chat'), '{"version":1,"activity":[');
    expect(history.load('chat')).toBeUndefined();

    writeFileSync(file('chat'), JSON.stringify({ version: 2, activity: [] }));
    expect(history.load('chat')).toBeUndefined();

    writeFileSync(
      file('chat'),
      JSON.stringify({
        version: 1,
        activity: [
          { time: 1, kind: 'you', text: 'x'.repeat(MAX_HISTORY_BYTES) },
        ],
      }),
    );
    expect(history.load('chat')).toBeUndefined();

    history.save('chat', thread([{ time: 5, kind: 'you', text: 'again' }]));
    history.flush();
    expect(history.load('chat')?.activity).toEqual([
      { time: 5, kind: 'you', text: 'again' },
    ]);
  });

  it('keeps the newest lines when the thread outgrows the size limit', () => {
    const long = 'y'.repeat(7000);
    const activity: ActivityEntry[] = Array.from({ length: 200 }, (_, i) => ({
      time: i + 1,
      kind: 'agent',
      text: `${i} ${long}`,
    }));
    history.save('chat', thread(activity));
    history.flush();

    expect(statSync(file('chat')).size).toBeLessThanOrEqual(MAX_HISTORY_BYTES);
    const kept = history.load('chat')!.activity;
    expect(kept.length).toBeGreaterThan(100);
    expect(kept.length).toBeLessThan(200);
    expect(kept.at(-1)!.text.startsWith('199 ')).toBe(true);
    expect(kept[0].time).toBe(200 - kept.length + 1);
  });

  it('keeps at most the 200 lines the chat pane shows', () => {
    const activity: ActivityEntry[] = Array.from({ length: 250 }, (_, i) => ({
      time: i + 1,
      kind: 'note',
      text: `line ${i}`,
    }));
    history.save('chat', thread(activity));
    history.flush();
    const kept = history.load('chat')!.activity;
    expect(kept).toHaveLength(200);
    expect(kept[0].text).toBe('line 50');
  });

  it('removes a chat’s history, a save still waiting included', () => {
    vi.useFakeTimers();
    history.save('chat', thread([{ time: 1, kind: 'you', text: 'one' }]));
    history.flush();
    history.save('chat', thread([{ time: 2, kind: 'you', text: 'two' }]));

    history.remove('chat');
    vi.advanceTimersByTime(1000);

    expect(existsSync(file('chat'))).toBe(false);
    expect(history.load('chat')).toBeUndefined();
  });

  it('never reads or writes through a link', () => {
    const elsewhere = path.join(path.dirname(base), 'elsewhere');
    mkdirSync(elsewhere);
    writeFileSync(
      path.join(elsewhere, 'chat.json'),
      JSON.stringify({
        version: 1,
        activity: [{ time: 1, kind: 'you', text: 'planted' }],
      }),
    );
    symlinkSync(elsewhere, path.join(base, HISTORY_FOLDER));
    expect(history.load('chat')).toBeUndefined();
    history.save('chat', thread([{ time: 1, kind: 'you', text: 'mine' }]));
    history.flush();
    expect(
      JSON.parse(readFileSync(path.join(elsewhere, 'chat.json'), 'utf8'))
        .activity[0].text,
    ).toBe('planted');

    rmSync(path.join(base, HISTORY_FOLDER));
    mkdirSync(path.join(base, HISTORY_FOLDER));
    symlinkSync(path.join(elsewhere, 'chat.json'), file('chat'));
    expect(history.load('chat')).toBeUndefined();
  });
});

describe('parseThread (a kept file is data, checked line by line)', () => {
  it('drops lines that are not what the app writes, and cuts long ones', () => {
    const parsed = parseThread({
      version: 1,
      sessionId: SESSION,
      activity: [
        { time: 1, kind: 'you', text: 'hello' },
        { time: 2, kind: 'html', text: '<b>x</b>' },
        { time: 'soon', kind: 'agent', text: 'x' },
        { time: 3, kind: 'agent', text: '' },
        { time: 4, kind: 'tool', text: 'z'.repeat(1000) },
        { time: 5, kind: 'agent', text: 'a'.repeat(9000) },
        { time: 6, kind: 'note', text: 'hidden‮right-to-left' },
        null,
        'text',
      ],
    })!;
    expect(parsed.activity.map((e) => [e.time, e.kind])).toEqual([
      [1, 'you'],
      [4, 'tool'],
      [5, 'agent'],
      [6, 'note'],
    ]);
    expect(parsed.activity[1].text).toHaveLength(300);
    expect(parsed.activity[2].text).toHaveLength(8000);
    expect(parsed.activity[3].text).toBe('hidden⟨U+202E⟩right-to-left');
  });

  it('passes on only a real session id, as Claude Code makes them', () => {
    for (const bad of ['--dangerously-skip-permissions', '../x', 42, ''])
      expect(
        parseThread({ version: 1, sessionId: bad, activity: [] })?.sessionId,
      ).toBeUndefined();
    expect(
      parseThread({ version: 1, sessionId: SESSION, activity: [] })?.sessionId,
    ).toBe(SESSION);
  });

  it('keeps the local model a conversation ran on, when it is one', () => {
    history.save(
      'chat',
      thread([{ time: 1, kind: 'you', text: 'x' }], {
        local: 'qwen/qwen3.5-2b',
      }),
    );
    history.flush();
    expect(new ChatHistory(() => base).load('chat')?.local).toBe(
      'qwen/qwen3.5-2b',
    );
    for (const bad of ['../x', 'a b', 42, ''])
      expect(
        parseThread({ version: 1, local: bad, activity: [] })?.local,
      ).toBeUndefined();
  });
});

describe('chatSlugOf', () => {
  it('names only a folder exactly one level inside the chats folder', () => {
    expect(chatSlugOf('/c/claudegentic/chat-2', '/c/claudegentic')).toBe(
      'chat-2',
    );
    expect(
      chatSlugOf('/c/claudegentic/.history', '/c/claudegentic'),
    ).toBeUndefined();
    expect(chatSlugOf('/c/elsewhere/chat', '/c/claudegentic')).toBeUndefined();
  });
});
