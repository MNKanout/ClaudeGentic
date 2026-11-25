import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  OLD_USER_DATA_FOLDER,
  claudeProjectName,
  moveToNewName,
} from './appRename';

// Every test runs on a made-up home folder of its own (real path: macOS
// temp folders sit behind a /var → /private/var link), never the real one.
let home: string;
let appData: string;
let userData: string;
let logged: string[];

beforeEach(() => {
  home = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'vo-rename-')));
  appData = path.join(home, 'Library', 'Application Support');
  userData = path.join(appData, 'ClaudeGentic');
  mkdirSync(appData, { recursive: true });
  logged = [];
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

const at = (...parts: string[]) => path.join(home, ...parts);
const oldApp = () => at('.voice-orchestrator');
const newApp = () => at('.claudegentic');
const oldChats = () => at('.claude', 'voice-orchestrator');
const newChats = () => at('.claude', 'claudegentic');
const oldUserData = () => path.join(appData, OLD_USER_DATA_FOLDER);

const run = (testMode = false) =>
  moveToNewName({
    home,
    appData,
    userData,
    testMode,
    log: (line) => logged.push(line),
  });

function write(file: string, text: string) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text);
}

// What the old app left: its config with a chat and a project, the chat's
// folder and history, its Claude folder with the chat's conversations and
// the CLAUDE.md link, and Electron's data.
function oldInstall() {
  const project = at('dev', 'billing');
  mkdirSync(project, { recursive: true });
  write(
    path.join(oldApp(), 'config.json'),
    JSON.stringify(
      {
        maxAgents: 3,
        projects: [
          { path: project, permissionMode: 'auto' },
          {
            path: path.join(oldChats(), 'jobagento'),
            chat: true,
            name: 'JobAgento',
            plugin: 'jobagento@jobagento',
          },
        ],
      },
      null,
      2,
    ),
  );
  write(path.join(oldApp(), 'sign-ins.json'), '{"version":1,"data":"x"}');
  write(path.join(oldChats(), 'jobagento', 'notes.md'), 'my notes');
  write(path.join(oldChats(), '.history', 'jobagento.json'), '{"version":1}');
  const sessions = path.join(
    oldApp(),
    'claude',
    'projects',
    claudeProjectName(path.join(oldChats(), 'jobagento')),
  );
  write(path.join(sessions, 'abc.jsonl'), '{}\n');
  write(at('.claude', 'CLAUDE.md'), 'Never commit to main.');
  symlinkSync(
    at('.claude', 'CLAUDE.md'),
    path.join(oldApp(), 'claude', 'CLAUDE.md'),
  );
  write(path.join(oldUserData(), 'Local Storage', 'x'), 'prefs');
  return { project };
}

describe('moving the app to its new name', () => {
  it('does nothing on a fresh install', () => {
    run();
    expect(existsSync(newApp())).toBe(false);
    expect(existsSync(newChats())).toBe(false);
    expect(existsSync(userData)).toBe(false);
    expect(logged).toEqual([]);
  });

  it('moves the old folders and points the chats at their new place', () => {
    const { project } = oldInstall();
    run();
    expect(logged).toEqual([]);
    for (const gone of [oldApp(), oldChats(), oldUserData()])
      expect(existsSync(gone)).toBe(false);
    expect(readFileSync(path.join(newApp(), 'sign-ins.json'), 'utf8')).toBe(
      '{"version":1,"data":"x"}',
    );
    expect(
      readFileSync(path.join(newChats(), 'jobagento', 'notes.md'), 'utf8'),
    ).toBe('my notes');
    expect(
      existsSync(path.join(newChats(), '.history', 'jobagento.json')),
    ).toBe(true);
    expect(
      readFileSync(path.join(userData, 'Local Storage', 'x'), 'utf8'),
    ).toBe('prefs');

    // config.json: the chat names its new folder; the rest is as it was.
    const config = JSON.parse(
      readFileSync(path.join(newApp(), 'config.json'), 'utf8'),
    );
    expect(config).toEqual({
      maxAgents: 3,
      projects: [
        { path: project, permissionMode: 'auto' },
        {
          path: path.join(newChats(), 'jobagento'),
          chat: true,
          name: 'JobAgento',
          plugin: 'jobagento@jobagento',
        },
      ],
    });
    expect(lstatSync(path.join(newApp(), 'config.json')).mode & 0o777).toBe(
      0o600,
    );

    // The chat's conversations are where Claude Code looks for its new path.
    const projects = path.join(newApp(), 'claude', 'projects');
    expect(readdirSync(projects)).toEqual([
      claudeProjectName(path.join(newChats(), 'jobagento')),
    ]);
    expect(
      existsSync(
        path.join(
          projects,
          claudeProjectName(path.join(newChats(), 'jobagento')),
          'abc.jsonl',
        ),
      ),
    ).toBe(true);

    // The CLAUDE.md link still leads to the user's own file.
    expect(readlinkSync(path.join(newApp(), 'claude', 'CLAUDE.md'))).toBe(
      at('.claude', 'CLAUDE.md'),
    );
  });

  it('names Claude Code’s folder for a path the way Claude Code does', () => {
    expect(claudeProjectName('/Users/me/.claude/claudegentic/chat-2')).toBe(
      '-Users-me--claude-claudegentic-chat-2',
    );
  });

  it('never merges into a new folder that is already there', () => {
    oldInstall();
    write(path.join(newApp(), 'config.json'), '{"maxAgents":1}');
    mkdirSync(path.join(newChats(), 'chat'), { recursive: true });
    write(path.join(userData, 'Local State'), '{}');
    run();
    // The old folders stay, untouched.
    for (const kept of [oldApp(), oldChats(), oldUserData()])
      expect(existsSync(kept)).toBe(true);
    expect(existsSync(path.join(oldChats(), 'jobagento', 'notes.md'))).toBe(
      true,
    );
    expect(readFileSync(path.join(newApp(), 'config.json'), 'utf8')).toBe(
      '{"maxAgents":1}',
    );
    expect(existsSync(path.join(newChats(), 'jobagento'))).toBe(false);
    expect(readdirSync(userData)).toEqual(['Local State']);
  });

  it('moves Electron’s data into the empty folder Electron made at start', () => {
    oldInstall();
    // Electron makes the new (empty) userData folder before the app's code.
    mkdirSync(userData);
    run();
    expect(existsSync(oldUserData())).toBe(false);
    expect(readdirSync(userData).length).toBeGreaterThan(0);
  });

  it('leaves an empty new folder alone when there is nothing to move', () => {
    mkdirSync(userData);
    run();
    expect(existsSync(userData)).toBe(true);
    expect(readdirSync(userData)).toEqual([]);
  });

  it('changes nothing the second time', () => {
    oldInstall();
    run();
    const config = readFileSync(path.join(newApp(), 'config.json'), 'utf8');
    run();
    expect(readFileSync(path.join(newApp(), 'config.json'), 'utf8')).toBe(
      config,
    );
    expect(logged).toEqual([]);
  });

  it('refuses an old folder that is a link, and says so once', () => {
    const elsewhere = at('elsewhere');
    write(path.join(elsewhere, 'config.json'), '{}');
    symlinkSync(elsewhere, oldApp());
    run();
    expect(lstatSync(oldApp()).isSymbolicLink()).toBe(true);
    expect(existsSync(newApp())).toBe(false);
    expect(logged).toEqual([
      `Not moving ${oldApp()}: it isn't a plain folder.`,
    ]);
  });

  it('carries on with the new place when a move fails', () => {
    oldInstall();
    // ~/.claude/claudegentic's parent can't be written: the chats can't move.
    const claude = at('.claude');
    chmodSync(claude, 0o500);
    try {
      run();
    } finally {
      chmodSync(claude, 0o700);
    }
    expect(logged).toHaveLength(1);
    expect(logged[0]).toContain(`Could not move ${oldChats()}`);
    expect(existsSync(path.join(oldChats(), 'jobagento', 'notes.md'))).toBe(
      true,
    );
    // The rest moved; the chat still names the folder it is in.
    expect(existsSync(path.join(newApp(), 'config.json'))).toBe(true);
    const config = JSON.parse(
      readFileSync(path.join(newApp(), 'config.json'), 'utf8'),
    );
    expect(config.projects[1].path).toBe(path.join(oldChats(), 'jobagento'));
  });

  // A chats folder at the new name that holds other chats (one a test run
  // made, say) must not take over the old chats' paths or conversations.
  it('leaves the chats pointing at the old folder while it is still there', () => {
    oldInstall();
    mkdirSync(path.join(newChats(), 'jobagento'), { recursive: true });
    run();
    expect(existsSync(path.join(oldChats(), 'jobagento', 'notes.md'))).toBe(
      true,
    );
    const config = JSON.parse(
      readFileSync(path.join(newApp(), 'config.json'), 'utf8'),
    );
    expect(config.projects[1].path).toBe(path.join(oldChats(), 'jobagento'));
    expect(readdirSync(path.join(newApp(), 'claude', 'projects'))).toEqual([
      claudeProjectName(path.join(oldChats(), 'jobagento')),
    ]);
  });

  // Agents run in a chat's real path, so with ~/.claude a link Claude Code
  // named the conversations' folder after where the link leads.
  it('moves the conversations named after the real chats folder', () => {
    const real = at('dotfiles', 'claude');
    mkdirSync(real, { recursive: true });
    symlinkSync(real, at('.claude'));
    oldInstall();
    const projects = path.join(oldApp(), 'claude', 'projects');
    rmSync(projects, { recursive: true });
    const oldReal = path.join(real, 'voice-orchestrator', 'jobagento');
    write(path.join(projects, claudeProjectName(oldReal), 'abc.jsonl'), '{}\n');
    run();
    expect(readdirSync(path.join(newApp(), 'claude', 'projects'))).toEqual([
      claudeProjectName(path.join(real, 'claudegentic', 'jobagento')),
    ]);
  });

  it('heals a chat path a crash left behind after the move', () => {
    mkdirSync(path.join(newChats(), 'chat'), { recursive: true });
    write(
      path.join(newApp(), 'config.json'),
      JSON.stringify({
        projects: [{ path: path.join(oldChats(), 'chat'), chat: true }],
      }),
    );
    const sessions = path.join(newApp(), 'claude', 'projects');
    mkdirSync(
      path.join(sessions, claudeProjectName(path.join(oldChats(), 'chat'))),
      { recursive: true },
    );
    run();
    expect(
      JSON.parse(readFileSync(path.join(newApp(), 'config.json'), 'utf8'))
        .projects[0].path,
    ).toBe(path.join(newChats(), 'chat'));
    expect(readdirSync(sessions)).toEqual([
      claudeProjectName(path.join(newChats(), 'chat')),
    ]);
  });

  it('leaves a config.json that isn’t JSON alone', () => {
    write(path.join(newApp(), 'config.json'), 'not json');
    run();
    expect(readFileSync(path.join(newApp(), 'config.json'), 'utf8')).toBe(
      'not json',
    );
  });

  it('points a link into an old folder at the new one', () => {
    mkdirSync(path.join(newApp(), 'claude'), { recursive: true });
    const link = path.join(newApp(), 'claude', 'CLAUDE.md');
    symlinkSync(path.join(oldApp(), 'CLAUDE.md'), link);
    run();
    expect(readlinkSync(link)).toBe(path.join(newApp(), 'CLAUDE.md'));
  });

  it('moves and changes nothing in automated tests', () => {
    oldInstall();
    run(true);
    for (const kept of [oldApp(), oldChats(), oldUserData()])
      expect(existsSync(kept)).toBe(true);
    for (const absent of [newApp(), newChats(), userData])
      expect(existsSync(absent)).toBe(false);
  });
});
