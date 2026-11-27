import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { frontmatter, readPluginInventory, serverView } from './plugins';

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

// A home folder with a Claude Code setup: one plugin with everything in
// the standard places, one that names its own places, a standalone server
// for all folders and one for a single project.
function home(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'vo-plugins-'));
  made.push(dir);
  const cache = path.join(dir, '.claude/plugins/cache');
  const full = path.join(cache, 'shop/full/1.0.0');
  const custom = path.join(cache, 'other/custom/2.0.0');
  write(path.join(dir, '.claude/plugins/installed_plugins.json'), {
    version: 2,
    plugins: {
      'full@shop': [{ installPath: full, version: '1.0.0', scope: 'user' }],
      'custom@other': [{ installPath: custom, version: '2.0.0' }],
      'gone@shop': [{ installPath: path.join(cache, 'nope') }],
    },
  });
  write(path.join(dir, '.claude/settings.json'), {
    enabledPlugins: { 'full@shop': true, 'custom@other': false },
  });

  write(path.join(full, '.claude-plugin/plugin.json'), {
    name: 'full',
    displayName: 'Full Plugin',
    description: 'Does everything.',
    author: { name: 'Ada', email: 'ada@example.com' },
    homepage: 'https://example.com/full',
    icon: './logo.png',
  });
  write(path.join(full, 'logo.png'), 'PNGDATA');
  write(
    path.join(full, 'skills/deploy/SKILL.md'),
    '---\nname: deploy\ndescription: >\n  Ships the app\n  to production.\n---\n# Deploy',
  );
  write(
    path.join(full, 'commands/review.md'),
    '---\ndescription: "Review the diff"\nargument-hint: "<pr>"\n---\nBody',
  );
  write(path.join(full, 'agents/writer.md'), '---\nname: writer\n---\n');
  write(path.join(full, 'hooks/hooks.json'), {
    hooks: { SessionStart: [], PreToolUse: [] },
  });
  write(path.join(full, '.mcp.json'), {
    mcpServers: {
      api: {
        type: 'http',
        url: 'https://mcp.example.com/mcp?token=SECRET-QUERY',
        headers: { Authorization: 'Bearer SECRET-HEADER' },
      },
      browser: {
        command: 'python3',
        args: [
          '${CLAUDE_PLUGIN_ROOT}/scripts/playwright_mcp.py',
          '--key',
          'SECRET-ARG',
        ],
        env: { API_KEY: 'SECRET-ENV' },
      },
    },
  });

  // Names its own places, and one that leads out of its folder.
  const outside = path.join(dir, 'outside');
  write(path.join(outside, 'leak.md'), '---\nname: leaked\n---\n');
  write(path.join(custom, '.claude-plugin/plugin.json'), {
    name: 'custom',
    commands: './my-commands/',
    agents: ['./a/one.md', '../../../../../outside/leak.md'],
    skills: './.claude/skills/',
    hooks: ['./h1.json', './h2.json'],
    mcpServers: './servers.json',
  });
  write(path.join(custom, 'my-commands/go.md'), 'no frontmatter');
  write(
    path.join(custom, 'a/one.md'),
    '---\nname: one\ndescription: First\n---\n',
  );
  write(
    path.join(custom, '.claude/skills/tidy/SKILL.md'),
    '---\nname: tidy\n---\n',
  );
  write(path.join(custom, 'h1.json'), { hooks: { Stop: [] } });
  write(path.join(custom, 'h2.json'), { hooks: { Notification: [] } });
  write(path.join(custom, 'servers.json'), {
    mcpServers: {
      local: { command: '/usr/local/bin/uv', args: ['run', 'srv'] },
    },
  });
  symlinkSync(outside, path.join(custom, 'commands-link'));

  write(path.join(dir, '.claude.json'), {
    mcpServers: { docker: { command: 'docker', args: ['mcp', 'gateway'] } },
    projects: {
      [path.join(dir, 'dev/app')]: {
        mcpServers: {
          canva: { type: 'http', url: 'https://mcp.canva.com/mcp' },
        },
      },
      [path.join(dir, 'dev/plain')]: {},
      [dir]: {
        mcpServers: {
          notes: { type: 'http', url: 'https://notes.example.com/mcp' },
        },
      },
    },
  });
  return dir;
}

describe('the Plugins view inventory', () => {
  it('lists each installed plugin with what it adds, in the standard places', () => {
    const dir = home();
    const inv = readPluginInventory(dir);
    expect(inv.problem).toBeUndefined();
    expect(inv.plugins.map((p) => p.id)).toEqual(['custom@other', 'full@shop']);
    const full = inv.plugins.find((p) => p.id === 'full@shop')!;
    expect(full).toMatchObject({
      name: 'full',
      displayName: 'Full Plugin',
      version: '1.0.0',
      description: 'Does everything.',
      author: 'Ada',
      homepage: 'https://example.com/full',
      marketplace: 'shop',
      enabledInClaudeCode: true,
      folder: '~/.claude/plugins/cache/shop/full/1.0.0',
      skills: [{ name: 'deploy', description: 'Ships the app to production.' }],
      commands: [{ name: 'review', description: 'Review the diff' }],
      agents: [{ name: 'writer' }],
      hooks: ['SessionStart', 'PreToolUse'],
    });
    expect(full.icon).toBe(
      `data:image/png;base64,${Buffer.from('PNGDATA').toString('base64')}`,
    );
  });

  it('follows the places a manifest names, but never out of the plugin folder', () => {
    const inv = readPluginInventory(home());
    const custom = inv.plugins.find((p) => p.id === 'custom@other')!;
    expect(custom.enabledInClaudeCode).toBe(false);
    expect(custom.commands).toEqual([{ name: 'go' }]);
    expect(custom.agents).toEqual([{ name: 'one', description: 'First' }]);
    expect(custom.skills).toEqual([{ name: 'tidy' }]);
    expect(custom.hooks).toEqual(['Stop', 'Notification']);
    expect(custom.servers).toEqual([
      { name: 'local', kind: 'local', runs: 'uv run srv' },
    ]);
    expect(JSON.stringify(inv)).not.toContain('leaked');
  });

  it('never passes on keys or tokens, only that a server uses one', () => {
    const inv = readPluginInventory(home());
    const text = JSON.stringify(inv);
    for (const secret of [
      'SECRET-QUERY',
      'SECRET-HEADER',
      'SECRET-ARG',
      'SECRET-ENV',
    ])
      expect(text).not.toContain(secret);
    const full = inv.plugins.find((p) => p.id === 'full@shop')!;
    expect(full.servers).toEqual([
      {
        name: 'api',
        kind: 'online',
        runs: 'https://mcp.example.com/mcp',
        usesKey: true,
      },
      {
        name: 'browser',
        kind: 'local',
        runs: 'python3 scripts/playwright_mcp.py',
        browser: true,
        usesKey: true,
      },
    ]);
  });

  it('lists tool servers added outside plugins, for all folders or one', () => {
    expect(readPluginInventory(home()).servers).toEqual([
      {
        name: 'docker',
        kind: 'local',
        runs: 'docker mcp gateway',
        scope: 'All folders',
      },
      {
        name: 'canva',
        kind: 'online',
        runs: 'https://mcp.canva.com/mcp',
        scope: '~/dev/app',
      },
      {
        name: 'notes',
        kind: 'online',
        runs: 'https://notes.example.com/mcp',
        scope: 'Your home folder',
      },
    ]);
  });

  it("says so when Claude Code's plugin list can't be read, and still lists the rest", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'vo-plugins-'));
    made.push(dir);
    const inv = readPluginInventory(dir);
    expect(inv.problem).toContain("couldn't be read");
    expect(inv.plugins).toEqual([]);
    expect(inv.builtIn.map((t) => t.name)).toContain('Web fetch');
  });

  it('reads simple, quoted and folded front matter', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'vo-fm-'));
    made.push(dir);
    const file = path.join(dir, 'x.md');
    write(
      file,
      "---\nname: 'a'\ndescription: |\n  one\n  two\nother: x\n---\n",
    );
    expect(frontmatter(file)).toEqual({
      name: 'a',
      description: 'one two',
      other: 'x',
    });
    expect(frontmatter(path.join(dir, 'missing.md'))).toEqual({});
  });

  it('shows only plain words of a command, never something like a key', () => {
    expect(
      serverView('k', {
        command: '/usr/bin/node',
        args: ['sk_live_ABCDEFGHIJKLMNOPQRSTUVWXYZ012345', 'server.js'],
      })?.runs,
    ).toBe('node server.js');
    expect(
      serverView('k', {
        command: 'npx',
        args: ['@scope/mcp-server', 'token=abc'],
      })?.runs,
    ).toBe('npx @scope/mcp-server');
  });

  it('skips entries that are not tool servers', () => {
    expect(serverView('x', 'nope')).toBeUndefined();
    expect(serverView('x', { type: 'stdio' })).toBeUndefined();
    expect(serverView('x', { url: 'not a url' })).toEqual({
      name: 'x',
      kind: 'online',
      runs: 'an online address',
    });
  });
});
