// What's installed in the user's Claude Code, for the Plugins view: its
// plugins (with their skills, commands, agents, hooks and tool servers), the
// tool servers added outside plugins, and Claude Code's built-in tools.
//
// Read-only, and nothing here runs anything. Only names, descriptions and
// kinds leave this file: never a tool server's environment, headers or
// query string (they hold keys and tokens), only whether it uses one. A
// plugin's files are only read inside its own folder, whatever its manifest
// points to.
import {
  existsSync,
  readFileSync,
  readdirSync,
  realpathSync,
  statSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  BuiltInToolView,
  PluginInventory,
  PluginPart,
  PluginView,
  ToolServerView,
} from '../shared/types';

const MAX_ICON_BYTES = 256 * 1024;
const MAX_TEXT_BYTES = 64 * 1024;
const ICON_TYPES: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
};

// What every agent has without plugins, and how far it reaches here.
export const BUILT_IN_TOOLS: BuiltInToolView[] = [
  {
    name: 'Read files',
    description: 'Reads files, images and notebooks.',
    reach: "Only its project's folder",
  },
  {
    name: 'Write and edit files',
    description: 'Creates and changes files.',
    reach: "Only its project's folder; asks first in Manual",
  },
  {
    name: 'Search files',
    description: 'Finds files by name (Glob) and text in them (Grep).',
    reach: "Only its project's folder",
  },
  {
    name: 'Shell',
    description: 'Runs commands (Bash).',
    reach: "In the macOS sandbox, locked to its project's folder",
  },
  {
    name: 'Web fetch',
    description: 'Opens a web page and reads it.',
    reach: 'Any website; asks first in Manual',
  },
  {
    name: 'Web search',
    description: 'Searches the web.',
    reach: 'Asks first in Manual',
  },
  {
    name: 'Subagents',
    description: 'Hands part of a task to a helper agent.',
    reach: 'The same limits as the agent',
  },
  {
    name: 'To-do list',
    description: 'Keeps track of the steps of a task.',
    reach: 'Inside the agent only',
  },
];

export type Json = Record<string, unknown>;

export function readJson(file: string): Json | undefined {
  try {
    const value: unknown = JSON.parse(readFileSync(file, 'utf8'));
    return value && typeof value === 'object' && !Array.isArray(value)
      ? (value as Json)
      : undefined;
  } catch {
    return undefined;
  }
}

const text = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim() ? value.trim() : undefined;

const tilde = (file: string, home: string) =>
  file === home || file.startsWith(home + path.sep)
    ? `~${file.slice(home.length)}`
    : file;

// Where a standalone tool server applies, as the view says it.
const scopeOf = (folder: string, home: string) =>
  folder === home ? 'Your home folder' : tilde(folder, home);

// A path from a plugin's manifest, only if it stays inside the plugin's
// folder (links included).
export function inside(root: string, rel: unknown): string | undefined {
  if (typeof rel !== 'string' || !rel || rel.includes('\0')) return undefined;
  const full = path.resolve(root, rel);
  try {
    const real = realpathSync(full);
    const realRoot = realpathSync(root);
    return real === realRoot || real.startsWith(realRoot + path.sep)
      ? real
      : undefined;
  } catch {
    return undefined;
  }
}

// The name: and description: at the top of a skill, command or agent file.
export function frontmatter(file: string): Record<string, string> {
  let content: string;
  try {
    if (statSync(file).size > MAX_TEXT_BYTES * 4) return {};
    content = readFileSync(file, 'utf8');
  } catch {
    return {};
  }
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(content);
  if (!match) return {};
  const out: Record<string, string> = {};
  const lines = match[1].split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const kv = /^([A-Za-z][\w-]*):\s*(.*)$/.exec(lines[i]);
    if (!kv) continue;
    let value = kv[2].trim();
    // A folded or literal block (">" or "|"): the indented lines after it.
    if (/^[>|][-+]?$/.test(value)) {
      const block: string[] = [];
      while (i + 1 < lines.length && /^\s+\S/.test(lines[i + 1]))
        block.push(lines[++i].trim());
      value = block.join(' ');
    }
    out[kv[1]] = value.replace(/^(["'])([\s\S]*)\1$/, '$2');
  }
  return out;
}

const short = (value: string | undefined) =>
  value ? value.replace(/\s+/g, ' ').slice(0, 300) : undefined;

// The .md files of a folder, or one file.
function markdownFiles(target: string): string[] {
  try {
    if (statSync(target).isFile())
      return target.endsWith('.md') ? [target] : [];
    return readdirSync(target)
      .filter((f) => f.endsWith('.md'))
      .sort()
      .map((f) => path.join(target, f));
  } catch {
    return [];
  }
}

function locations(root: string, given: unknown, fallback: string): string[] {
  const list = Array.isArray(given) ? given : given ? [given] : [fallback];
  return list
    .map((rel) => inside(root, rel))
    .filter((p): p is string => Boolean(p));
}

function partsFromFiles(files: string[]): PluginPart[] {
  return files.map((file) => {
    const meta = frontmatter(file);
    return {
      name: meta.name || path.basename(file, '.md'),
      ...(meta.description ? { description: short(meta.description) } : {}),
    };
  });
}

function skills(root: string, given: unknown): PluginPart[] {
  const parts: PluginPart[] = [];
  for (const dir of locations(root, given, 'skills')) {
    let entries: string[] = [];
    try {
      entries = readdirSync(dir).sort();
    } catch {
      continue;
    }
    for (const entry of entries) {
      const file = path.join(dir, entry, 'SKILL.md');
      if (!existsSync(file)) continue;
      const meta = frontmatter(file);
      parts.push({
        name: meta.name || entry,
        ...(meta.description ? { description: short(meta.description) } : {}),
      });
    }
  }
  return parts;
}

// A plugin's hooks, by event, as its manifest or hooks/hooks.json has them.
export function rawHooks(root: string, given: unknown): Json {
  const out: Json = {};
  const add = (config: Json | undefined) => {
    const hooks = config?.hooks;
    if (hooks && typeof hooks === 'object' && !Array.isArray(hooks))
      for (const [event, entries] of Object.entries(hooks as Json))
        out[event] = [
          ...(Array.isArray(out[event]) ? (out[event] as unknown[]) : []),
          ...(Array.isArray(entries) ? entries : [entries]),
        ];
  };
  if (given && typeof given === 'object' && !Array.isArray(given))
    add(given as Json);
  else
    for (const file of locations(root, given, 'hooks/hooks.json'))
      add(readJson(file));
  return out;
}

const hookEvents = (root: string, given: unknown): string[] =>
  Object.keys(rawHooks(root, given));

const BROWSER = /playwright|puppeteer|chrom|browser|selenium/i;

// An argument safe to show: a short program, word or path, not an option
// and nothing that looks like a key (a long run of letters and digits).
function plainWord(word: string): boolean {
  return (
    !word.startsWith('-') &&
    word.length <= 64 &&
    /^[\w./${}@:-]+$/.test(word) &&
    !/[A-Za-z0-9_]{24,}/.test(word.replace(/\$\{CLAUDE_PLUGIN_ROOT\}/g, ''))
  );
}

// One tool server's entry, as the window may see it.
export function serverView(
  name: string,
  entry: unknown,
  root?: string,
  scope?: string,
): ToolServerView | undefined {
  if (!entry || typeof entry !== 'object') return undefined;
  const e = entry as Json;
  const usesKey =
    (e.env && typeof e.env === 'object' && Object.keys(e.env).length > 0) ||
    (e.headers &&
      typeof e.headers === 'object' &&
      Object.keys(e.headers).length > 0);
  const extra = {
    ...(usesKey ? { usesKey: true } : {}),
    ...(scope ? { scope } : {}),
  };
  if (typeof e.url === 'string') {
    let runs = 'an online address';
    try {
      const url = new URL(e.url);
      runs = `${url.origin}${url.pathname}`;
      if (url.username || url.password || url.search) extra.usesKey = true;
    } catch {
      // Not a valid address: shown as such.
    }
    return { name, kind: 'online', runs, ...extra };
  }
  if (typeof e.command === 'string') {
    const args = Array.isArray(e.args)
      ? e.args.filter((a): a is string => typeof a === 'string')
      : [];
    // The program and the arguments that say what it is, not its options
    // (which may hold paths or keys).
    const words = [path.basename(e.command), ...args.slice(0, 2)]
      .filter(plainWord)
      .map((w) =>
        w
          .replace(/\$\{CLAUDE_PLUGIN_ROOT\}\/?/g, '')
          .replace(root ? root + path.sep : '\0', ''),
      );
    const runs = words.join(' ');
    return {
      name,
      kind: 'local',
      runs,
      ...(BROWSER.test(`${name} ${e.command} ${args.join(' ')}`)
        ? { browser: true }
        : {}),
      ...extra,
    };
  }
  return undefined;
}

function serversOf(entries: unknown, root?: string, scope?: string) {
  const out: ToolServerView[] = [];
  if (!entries || typeof entries !== 'object') return out;
  for (const [name, entry] of Object.entries(entries as Json)) {
    const view = serverView(name, entry, root, scope);
    if (view) out.push(view);
  }
  return out;
}

// A plugin's tool servers, by name, as its manifest or .mcp.json has them.
export function rawServers(root: string, given: unknown): Json {
  const out: Json = {};
  const add = (config: unknown) => {
    const c = config as Json | undefined;
    const servers = c?.mcpServers ?? c;
    if (servers && typeof servers === 'object' && !Array.isArray(servers))
      Object.assign(out, servers);
  };
  if (given && typeof given === 'object' && !Array.isArray(given)) add(given);
  else
    for (const file of locations(root, given, '.mcp.json')) add(readJson(file));
  return out;
}

const pluginServers = (root: string, given: unknown): ToolServerView[] =>
  serversOf(rawServers(root, given), root);

function icon(root: string, given: unknown): string | undefined {
  const file = inside(root, given);
  const type = file && ICON_TYPES[path.extname(file).toLowerCase()];
  if (!file || !type) return undefined;
  try {
    if (statSync(file).size > MAX_ICON_BYTES) return undefined;
    return `data:${type};base64,${readFileSync(file).toString('base64')}`;
  } catch {
    return undefined;
  }
}

function author(value: unknown): string | undefined {
  if (typeof value === 'string') return text(value);
  if (value && typeof value === 'object') return text((value as Json).name);
  return undefined;
}

function homepage(value: unknown): string | undefined {
  const url = text(value);
  return url?.startsWith('https://') ? url : undefined;
}

export function readPlugin(
  id: string,
  root: string,
  enabled: boolean,
  version: string | undefined,
  home: string,
): PluginView {
  const [name, marketplace = ''] = id.split('@');
  const manifest = readJson(path.join(root, '.claude-plugin', 'plugin.json'));
  const m = manifest ?? {};
  return {
    id,
    name: text(m.name) ?? name,
    displayName: text(m.displayName) ?? text(m.name) ?? name,
    ...(text(m.version) || version
      ? { version: text(m.version) ?? version }
      : {}),
    ...(text(m.description) ? { description: short(text(m.description)) } : {}),
    ...(author(m.author) ? { author: author(m.author) } : {}),
    ...(homepage(m.homepage) ? { homepage: homepage(m.homepage) } : {}),
    marketplace,
    enabledInClaudeCode: enabled,
    ...(icon(root, m.icon) ? { icon: icon(root, m.icon) } : {}),
    folder: tilde(root, home),
    skills: skills(root, m.skills),
    commands: partsFromFiles(
      locations(root, m.commands, 'commands').flatMap(markdownFiles),
    ),
    agents: partsFromFiles(
      locations(root, m.agents, 'agents').flatMap(markdownFiles),
    ),
    hooks: hookEvents(root, m.hooks),
    servers: pluginServers(root, m.mcpServers),
    ...(manifest ? {} : { problem: "Its manifest couldn't be read." }),
  };
}

// Everything the Plugins view shows. `home` is the user's home folder.
export function readPluginInventory(home = os.homedir()): PluginInventory {
  const claude = path.join(home, '.claude');
  const installed = readJson(
    path.join(claude, 'plugins', 'installed_plugins.json'),
  );
  const settings = readJson(path.join(claude, 'settings.json'));
  const enabled = (settings?.enabledPlugins ?? {}) as Record<string, unknown>;

  const plugins: PluginView[] = [];
  const list = (installed?.plugins ?? {}) as Record<string, unknown>;
  for (const [id, entries] of Object.entries(list)) {
    const entry = (Array.isArray(entries) ? entries[0] : entries) as
      | Json
      | undefined;
    const root = text(entry?.installPath);
    if (!root || !existsSync(root)) continue;
    plugins.push(
      readPlugin(id, root, enabled[id] === true, text(entry?.version), home),
    );
  }
  plugins.sort((a, b) => a.displayName.localeCompare(b.displayName));

  // Tool servers added to Claude Code directly: for every folder, or for one.
  const config = readJson(path.join(home, '.claude.json'));
  const servers = serversOf(config?.mcpServers, undefined, 'All folders');
  const projects = (config?.projects ?? {}) as Record<string, Json>;
  for (const [folder, project] of Object.entries(projects))
    servers.push(
      ...serversOf(project?.mcpServers, undefined, scopeOf(folder, home)),
    );

  return {
    plugins,
    servers,
    builtIn: BUILT_IN_TOOLS,
    ...(installed
      ? {}
      : { problem: "Claude Code's plugin list couldn't be read." }),
  };
}
