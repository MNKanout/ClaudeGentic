// Plugins the user allowed for agents, and what an agent session loads for
// them.
//
// A plugin is the user's Claude Code plugin (~/.claude/plugins), allowed in
// this app by a click (main.ts asks in a native dialog first). The grant is
// a fingerprint of what the plugin runs: its version, folder, tool servers
// and hooks. When any of that changes (an update), the grant no longer
// matches and the plugin isn't loaded until the user allows it again. It is
// checked from disk at every agent start, so nothing stale is trusted.
//
// What an allowed plugin gets in an agent:
// - its skills, commands, agents and hooks (the SDK's `plugins` option);
// - its tool servers, passed by the app under the names Claude Code gives
//   them (plugin_<plugin>_<server>), so its agents find their tools. The
//   app passes them itself (skipMcpDiscovery) and keeps strictMcpConfig on:
//   nothing else starts one. Online ones go through the app, which adds
//   its sign-in (pluginProxy.ts, pluginSignIn.ts);
// - read-only access to its own folder and its data folder (where its setup
//   keeps things such as a Python environment). Nothing else: the agent's
//   folder lock holds as before, and nothing is writable outside it.
//
// Its servers and hooks are programs: they run outside the folder lock, as
// in Claude Code. That's what the user is asked about.
import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  McpServerConfig,
  SdkPluginConfig,
} from '@anthropic-ai/claude-agent-sdk';
import type { PluginAccess } from '../shared/types';
import type { RemoteServer } from './pluginProxy';
import { type Json, rawHooks, rawServers, readJson } from './plugins';

// Plugin id ("jobagento@jobagento") → the fingerprint the user allowed.
export type PluginGrants = Record<string, string>;

// What an agent session loads for the allowed plugins.
export type PluginRun = {
  plugins: SdkPluginConfig[];
  // Its local servers (programs); main.ts adds the online ones, reached
  // through the app.
  mcpServers: Record<string, McpServerConfig>;
  // Read-only folders outside the agent's own: each plugin's folder and its
  // data folder.
  readDirs: string[];
  // Its online servers.
  remote: RemoteServer[];
  // Each server's readable name by its key ("Job Agento"), for the
  // approval card.
  labels?: Record<string, string>;
};

export const NO_PLUGINS: PluginRun = {
  plugins: [],
  mcpServers: {},
  readDirs: [],
  remote: [],
};

export type InstalledPlugin = {
  id: string;
  name: string;
  displayName: string;
  version?: string;
  // Its real folder, inside ~/.claude/plugins.
  root: string;
  servers: Json;
  hooks: Json;
};

// A name Claude Code uses as is in folder and tool names.
const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

const text = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim() ? value.trim() : undefined;

function realDir(dir: string): string | undefined {
  try {
    return realpathSync(dir);
  } catch {
    return undefined;
  }
}

// The user's Claude Code plugins, each only if its folder is really inside
// ~/.claude/plugins (a bad list entry must never open, say, the home folder)
// and its name is one Claude Code uses as is.
export function installedPlugins(home = os.homedir()): InstalledPlugin[] {
  const base = realDir(path.join(home, '.claude', 'plugins'));
  if (!base) return [];
  const list = readJson(path.join(base, 'installed_plugins.json'))?.plugins;
  if (!list || typeof list !== 'object') return [];
  const out: InstalledPlugin[] = [];
  for (const [id, entries] of Object.entries(list as Json)) {
    const entry = (Array.isArray(entries) ? entries[0] : entries) as
      | Json
      | undefined;
    const given = text(entry?.installPath);
    const root = given && realDir(given);
    if (!root || !root.startsWith(base + path.sep)) continue;
    const manifest =
      readJson(path.join(root, '.claude-plugin', 'plugin.json')) ?? {};
    const name = text(manifest.name) ?? id.split('@')[0];
    if (!SAFE_NAME.test(name)) continue;
    out.push({
      id,
      name,
      displayName: text(manifest.displayName) ?? name,
      version: text(manifest.version) ?? text(entry?.version),
      root,
      servers: rawServers(root, manifest.mcpServers),
      hooks: rawHooks(root, manifest.hooks),
    });
  }
  return out;
}

const keys = (value: unknown) =>
  value && typeof value === 'object' ? Object.keys(value).sort() : [];

// What the user agrees to, in a stable form: a change to any of it (an
// update, a new server or hook) asks again. Keys and tokens themselves are
// left out (only which ones a server uses), so the hash never carries one.
export function pluginFingerprint(plugin: InstalledPlugin): string {
  const servers = Object.keys(plugin.servers)
    .sort()
    .map((name) => {
      const e = (plugin.servers[name] ?? {}) as Json;
      return {
        name,
        type: e.type ?? null,
        command: e.command ?? null,
        args: e.args ?? null,
        url: e.url ?? null,
        env: keys(e.env),
        headers: keys(e.headers),
      };
    });
  const hooks = Object.keys(plugin.hooks)
    .sort()
    .map((event) => [event, plugin.hooks[event]]);
  return createHash('sha256')
    .update(
      JSON.stringify({
        id: plugin.id,
        version: plugin.version ?? null,
        root: plugin.root,
        servers,
        hooks,
      }),
    )
    .digest('hex');
}

// Where Claude Code keeps a plugin's data for a plugin the app loads (its
// ${CLAUDE_PLUGIN_DATA}): "<Claude folder>/plugins/data/<name>-inline".
export function pluginDataDir(
  name: string,
  claudeConfigDir = path.join(os.homedir(), '.claude'),
): string {
  return path.join(claudeConfigDir, 'plugins', 'data', `${name}-inline`);
}

const PLACEHOLDERS = /\$\{CLAUDE_PLUGIN_(ROOT|DATA)\}/g;

function expand(value: unknown, root: string, data: string): unknown {
  if (typeof value === 'string')
    return value.replace(PLACEHOLDERS, (_, which) =>
      which === 'ROOT' ? root : data,
    );
  if (Array.isArray(value)) return value.map((v) => expand(v, root, data));
  if (value && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [k, expand(v, root, data)]),
    );
  return value;
}

const strings = (value: unknown): Record<string, string> =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? Object.fromEntries(
        Object.entries(value).filter(
          (kv): kv is [string, string] => typeof kv[1] === 'string',
        ),
      )
    : {};

// One of the plugin's tool servers as the SDK takes it, or undefined if it
// isn't one the app can start (an unknown kind).
export function serverConfig(
  entry: unknown,
  root: string,
  data: string,
): McpServerConfig | undefined {
  if (!entry || typeof entry !== 'object') return undefined;
  const e = expand(entry, root, data) as Json;
  if (typeof e.url === 'string') {
    const type = e.type === 'sse' ? 'sse' : 'http';
    if (e.type !== undefined && e.type !== type) return undefined;
    const headers = strings(e.headers);
    return {
      type,
      url: e.url,
      ...(Object.keys(headers).length ? { headers } : {}),
    };
  }
  if (typeof e.command !== 'string') return undefined;
  if (e.type !== undefined && e.type !== 'stdio') return undefined;
  const args = Array.isArray(e.args)
    ? e.args.filter((a): a is string => typeof a === 'string')
    : [];
  return {
    type: 'stdio',
    command: e.command,
    args,
    // As Claude Code sets them for a plugin's servers.
    env: {
      ...strings(e.env),
      CLAUDE_PLUGIN_ROOT: root,
      CLAUDE_PLUGIN_DATA: data,
    },
  };
}

// The allowed plugins whose grant still matches, as an agent loads them.
export function pluginRun(
  grants: PluginGrants,
  claudeConfigDir?: string,
  home = os.homedir(),
): PluginRun {
  if (Object.keys(grants).length === 0) return NO_PLUGINS;
  const labels: Record<string, string> = {};
  const run: PluginRun = {
    plugins: [],
    mcpServers: {},
    readDirs: [],
    remote: [],
    labels,
  };
  for (const plugin of installedPlugins(home)) {
    if (grants[plugin.id] !== pluginFingerprint(plugin)) continue;
    const data = pluginDataDir(plugin.name, claudeConfigDir);
    run.plugins.push({
      type: 'local',
      path: plugin.root,
      skipMcpDiscovery: true,
    });
    for (const [server, entry] of Object.entries(plugin.servers)) {
      const config = serverConfig(entry, plugin.root, data);
      const key = `plugin_${plugin.name}_${server}`;
      labels[key] =
        server === plugin.name
          ? plugin.displayName
          : `${plugin.displayName} ${server}`;
      if (config?.type === 'http' || config?.type === 'sse')
        run.remote.push({
          key,
          signInKey: signInKey(plugin.id, server),
          label: `${plugin.displayName} (${server})`,
          type: config.type,
          url: config.url,
          headers: config.headers ?? {},
        });
      else if (config) run.mcpServers[key] = config;
    }
    run.readDirs.push(plugin.root, data);
  }
  return run;
}

// The key a server's sign-in is kept under.
export const signInKey = (pluginId: string, server: string) =>
  `${pluginId} ${server}`;

// The online servers of the allowed plugins, by sign-in key, for the view
// and the sign-in buttons.
export function remoteServers(
  grants: PluginGrants,
  claudeConfigDir?: string,
  home = os.homedir(),
): Map<string, RemoteServer> {
  return new Map(
    pluginRun(grants, claudeConfigDir, home).remote.map((r) => [
      r.signInKey,
      r,
    ]),
  );
}

// How each installed plugin stands with the user's grants, for the view:
// allowed, or allowed before it changed (not loaded until allowed again).
export function pluginAccess(
  grants: PluginGrants,
  home = os.homedir(),
): Record<string, PluginAccess> {
  const out: Record<string, PluginAccess> = {};
  for (const plugin of installedPlugins(home)) {
    const grant = grants[plugin.id];
    if (grant)
      out[plugin.id] =
        grant === pluginFingerprint(plugin) ? 'allowed' : 'changed';
  }
  return out;
}

// The one installed plugin `id`, if it can be allowed.
export function findPlugin(
  id: unknown,
  home = os.homedir(),
): InstalledPlugin | undefined {
  if (typeof id !== 'string') return undefined;
  return installedPlugins(home).find((p) => p.id === id);
}

// What allowing `plugin` means, for the confirmation dialog.
export function consentDetail(plugin: InstalledPlugin): string {
  const servers = Object.keys(plugin.servers);
  const local = servers.filter(
    (s) => typeof (plugin.servers[s] as Json | undefined)?.command === 'string',
  );
  const online = servers.filter(
    (s) => typeof (plugin.servers[s] as Json | undefined)?.url === 'string',
  );
  const events = Object.keys(plugin.hooks);
  const lines = [
    'Agents you start from now on can use its skills, commands and agents.',
  ];
  if (local.length)
    lines.push(
      `It starts ${local.length} program${local.length === 1 ? '' : 's'} of its own (${local.join(', ')}). They run outside the agent's folder lock, with your access to this Mac.`,
    );
  if (online.length)
    lines.push(
      `It connects to ${online.length} online service${online.length === 1 ? '' : 's'} (${online.join(', ')}).`,
    );
  if (events.length) {
    lines.push(
      `It runs its own scripts on: ${events.join(', ')}. They run outside the folder lock too.`,
    );
    if (events.includes('PreToolUse'))
      lines.push(
        'Those scripts can approve some of its tool calls without asking you, or refuse them.',
      );
    if (events.includes('SessionStart'))
      lines.push(
        'A setup script runs when an agent starts; the first time it may download what the plugin needs.',
      );
  }
  lines.push(
    'Agents can read its folder and its data folder, but nothing else outside their project. Only allow plugins you trust.',
  );
  return lines.join('\n\n');
}
