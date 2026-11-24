import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  CHATS_FOLDER,
  chatFolder,
  chatFor,
  chatSlug,
  chatsRoot,
  makeChatFolder,
  setChatsRootForTests,
} from './chats';
import { type ProjectSetting, projectFolder, projectList } from './projects';

let home: string;
let base: string;

beforeEach(() => {
  home = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'vo-chats-')));
  base = path.join(home, '.claude', CHATS_FOLDER);
  setChatsRootForTests(base);
});

afterEach(() => {
  setChatsRootForTests(undefined);
  rmSync(home, { recursive: true, force: true });
});

const JOBAGENTO = {
  id: 'jobagento@jobagento',
  name: 'jobagento',
  displayName: 'JobAgento',
};

describe('where chats live', () => {
  it('is ~/.claude/voice-orchestrator, one name to change', () => {
    setChatsRootForTests(undefined);
    expect(chatsRoot('/Users/me')).toBe('/Users/me/.claude/voice-orchestrator');
  });

  it('names a chat folder with lower-case letters, digits and dashes only', () => {
    expect(chatSlug('JobAgento')).toBe('jobagento');
    expect(chatSlug('My Plugin 2!')).toBe('my-plugin-2');
    expect(chatSlug('../../etc')).toBe('etc');
    expect(chatSlug('..')).toBe('chat');
  });
});

describe('a chat for a plugin, or without one', () => {
  it("makes the plugin's chat once, in a folder named after it, and uses it again", () => {
    const first = chatFor([], JOBAGENTO);
    expect(first.path).toBe(path.join(base, 'jobagento'));
    expect(first.added).toEqual({
      path: path.join(base, 'jobagento'),
      chat: true,
      name: 'JobAgento',
      plugin: 'jobagento@jobagento',
    });
    expect(chatFolder(first.path)).toBe(path.join(base, 'jobagento'));
    const again = chatFor([first.added!], JOBAGENTO);
    expect(again).toEqual({ path: first.path });
  });

  it('makes a new chat without a plugin each time, numbered', () => {
    const one = chatFor([], undefined).added!;
    const two = chatFor([one], undefined).added!;
    const three = chatFor([one, two], undefined).added!;
    expect(
      [one, two, three].map((c) => [c.name, path.basename(c.path)]),
    ).toEqual([
      ['Chat', 'chat'],
      ['Chat 2', 'chat-2'],
      ['Chat 3', 'chat-3'],
    ]);
  });

  it("keeps a removed chat's folder and files, and uses them when it comes back", () => {
    const made = chatFor([], JOBAGENTO).path;
    mkdirSync(path.join(made, 'job-app'));
    // Removed from the list (the config): the folder stays.
    const back = chatFor([], JOBAGENTO);
    expect(back.path).toBe(made);
    expect(chatFolder(back.path)).toBe(made);
  });

  it('is listed with its own name, marked as a chat, next to projects', () => {
    const chat = chatFor([], JOBAGENTO).added!;
    const project = path.join(home, 'dev', 'jobagento');
    mkdirSync(project, { recursive: true });
    const list = projectList([{ path: project }, chat] as ProjectSetting[]);
    expect(list).toEqual([
      { name: 'jobagento (dev)', path: project, missing: false },
      {
        name: 'JobAgento (chat)',
        path: chat.path,
        missing: false,
        chat: true,
        plugin: 'jobagento@jobagento',
      },
    ]);
    expect(projectFolder(list[1], home)).toBe(chat.path);
  });
});

describe("a chat's folder, checked at every start", () => {
  const refused = (dir: string) => () => chatFolder(dir, base);

  it('refuses anything but a plain folder one level inside the chats folder', () => {
    makeChatFolder('ok', base);
    expect(chatFolder(path.join(base, 'ok'), base)).toBe(path.join(base, 'ok'));
    // Deeper, outside, the chats folder itself, a name that isn't a slug.
    mkdirSync(path.join(base, 'ok', 'inner'));
    expect(refused(path.join(base, 'ok', 'inner'))).toThrow(
      "isn't a chat folder",
    );
    expect(refused(home)).toThrow("isn't a chat folder");
    expect(refused(path.join(home, '.claude'))).toThrow("isn't a chat folder");
    expect(refused(base)).toThrow("isn't a chat folder");
    expect(refused(path.join(base, 'Bad Name'))).toThrow("isn't a chat folder");
    expect(refused(path.join(base, 'gone'))).toThrow("doesn't exist");
  });

  it('refuses a chat folder that became a link (to the home folder, say)', () => {
    mkdirSync(base, { recursive: true });
    symlinkSync(home, path.join(base, 'sneaky'));
    expect(refused(path.join(base, 'sneaky'))).toThrow("isn't a plain folder");
    expect(() => makeChatFolder('sneaky', base)).toThrow(
      "isn't a plain folder",
    );
  });

  it('refuses every chat when the chats folder itself is a link', () => {
    const elsewhere = path.join(home, 'elsewhere');
    mkdirSync(path.join(elsewhere, 'x'), { recursive: true });
    mkdirSync(path.dirname(base), { recursive: true });
    symlinkSync(elsewhere, base);
    expect(refused(path.join(base, 'x'))).toThrow("isn't a plain folder");
  });

  it('never lets a project marked as a chat (by editing the config) use another folder', () => {
    const project = path.join(home, 'dev', 'api');
    mkdirSync(project, { recursive: true });
    mkdirSync(base, { recursive: true });
    const [info] = projectList([{ path: project, chat: true, name: 'api' }]);
    expect(() => projectFolder(info, home)).toThrow("isn't a chat folder");
  });
});
