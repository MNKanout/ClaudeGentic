import { useCallback, useEffect, useMemo, useState } from 'react';
import type {
  BuiltInToolView,
  PluginInventory,
  PluginPart,
  PluginView,
  ServerCheck,
  ToolServerView,
} from '../shared/types';
import {
  GlobeIcon,
  PanelLeftIcon,
  PuzzleIcon,
  RefreshIcon,
  TerminalIcon,
} from './icons';
import { usePersistentFlag } from './usePersistentFlag';

// The Plugins view, like VS Code's Extensions: on the left, what's installed
// in your Claude Code (its plugins, the tool servers added outside plugins,
// and Claude Code's built-in tools); on the right, the details of the one
// picked, with a switch that lets this app's agents use a plugin. Turning it
// on asks again in the Mac's own dialog (main.ts) before anything runs.

// Signing in to a plugin's online server, and checking that it answers.
export type AccountActions = {
  signIn(id: string, server: string): Promise<{ ok: true } | { error: string }>;
  signOut(id: string, server: string): Promise<boolean>;
  check(id: string, server: string): Promise<ServerCheck>;
  // Something changed: read the list again.
  changed(): void;
};

type Pick =
  | { kind: 'plugin'; id: string }
  | { kind: 'server'; key: string }
  | { kind: 'builtin'; name: string };

const serverKey = (s: ToolServerView) => `${s.scope ?? ''}\u0000${s.name}`;

export default function PluginsPage() {
  const [inventory, setInventory] = useState<PluginInventory>();
  const [problem, setProblem] = useState<string>();
  const load = useCallback(() => {
    window.api
      .listPlugins()
      .then((inv) => {
        setInventory(inv);
        setProblem(undefined);
      })
      .catch((err: unknown) =>
        setProblem(err instanceof Error ? err.message : String(err)),
      );
  }, []);
  useEffect(load, [load]);
  const allow = useCallback(
    (id: string, allowed: boolean) => {
      window.api
        .allowPlugin(id, allowed)
        .catch(() => false)
        .finally(load);
    },
    [load],
  );
  const accounts = useMemo<AccountActions>(
    () => ({
      signIn: (id, server) => window.api.signInPluginServer(id, server),
      signOut: (id, server) => window.api.signOutPluginServer(id, server),
      check: (id, server) => window.api.checkPluginServer(id, server),
      changed: load,
    }),
    [load],
  );
  if (problem) return <p className="plugins-empty">{problem}</p>;
  if (!inventory) return <p className="plugins-empty">Reading your plugins…</p>;
  return (
    <PluginsPanel
      inventory={inventory}
      onRefresh={load}
      onAllow={allow}
      accounts={accounts}
    />
  );
}

export function PluginsPanel({
  inventory,
  onRefresh,
  onAllow,
  accounts,
  initialPick,
}: {
  inventory: PluginInventory;
  onRefresh?: () => void;
  // The plugin switch: let agents use plugin `id`, or stop.
  onAllow?: (id: string, allowed: boolean) => void;
  accounts?: AccountActions;
  initialPick?: Pick;
}) {
  const [filter, setFilter] = useState('');
  // The list folded to a thin strip, so the details get the whole width.
  const [listFolded, setListFolded] = usePersistentFlag('vo-fold-plugin-list');
  const [pick, setPick] = useState<Pick | undefined>(
    initialPick ??
      (inventory.plugins[0]
        ? { kind: 'plugin', id: inventory.plugins[0].id }
        : undefined),
  );
  const wanted = filter.trim().toLowerCase();
  const matches = (...words: (string | undefined)[]) =>
    !wanted || words.some((w) => w?.toLowerCase().includes(wanted));

  const plugins = inventory.plugins.filter((p) =>
    matches(p.displayName, p.name, p.description, p.author),
  );
  const servers = inventory.servers.filter((s) =>
    matches(s.name, s.runs, s.scope),
  );
  const builtIn = inventory.builtIn.filter((t) =>
    matches(t.name, t.description),
  );

  const picked =
    pick?.kind === 'plugin'
      ? inventory.plugins.find((p) => p.id === pick.id)
      : undefined;
  const pickedServer =
    pick?.kind === 'server'
      ? inventory.servers.find((s) => serverKey(s) === pick.key)
      : undefined;
  const pickedTool =
    pick?.kind === 'builtin'
      ? inventory.builtIn.find((t) => t.name === pick.name)
      : undefined;

  return (
    <div
      className={`plugins${listFolded ? ' plugins--list-folded' : ''}`}
      data-testid="plugins-view"
    >
      {listFolded ? (
        <div className="fold-strip">
          <button
            type="button"
            className="panel-toggle"
            onClick={() => setListFolded(false)}
            aria-label="Show the list"
            title="Show the list"
            data-testid="unfold-plugin-list"
          >
            <PanelLeftIcon size={15} />
          </button>
        </div>
      ) : (
        <div className="plugins-list" aria-label="Installed">
          <div className="plugins-search">
            <input
              type="search"
              value={filter}
              onChange={(event) => setFilter(event.target.value)}
              placeholder="Filter plugins and tools"
              aria-label="Filter plugins and tools"
            />
            <button
              type="button"
              className="plugins-refresh"
              onClick={() => setListFolded(true)}
              aria-label="Hide the list"
              title="Hide the list"
              data-testid="fold-plugin-list"
            >
              <PanelLeftIcon size={13} />
            </button>
            {onRefresh && (
              <button
                type="button"
                className="plugins-refresh"
                onClick={onRefresh}
                aria-label="Read again"
                title="Read again (after installing a plugin in Claude Code)"
              >
                <RefreshIcon size={13} />
              </button>
            )}
          </div>
          {inventory.problem && (
            <p className="plugins-note">{inventory.problem}</p>
          )}

          <ListSection title="Installed plugins" count={plugins.length}>
            {plugins.map((p) => (
              <ListRow
                key={p.id}
                active={pick?.kind === 'plugin' && pick.id === p.id}
                onClick={() => setPick({ kind: 'plugin', id: p.id })}
                icon={<PluginIcon plugin={p} />}
                title={p.displayName}
                version={p.version}
                subtitle={p.description}
                badges={pluginBadges(p)}
                testId={`plugin-${p.name}`}
              />
            ))}
          </ListSection>

          <ListSection title="Tool servers" count={servers.length}>
            {servers.map((s) => (
              <ListRow
                key={serverKey(s)}
                active={pick?.kind === 'server' && pick.key === serverKey(s)}
                onClick={() => setPick({ kind: 'server', key: serverKey(s) })}
                icon={<ServerIcon server={s} />}
                title={s.name}
                subtitle={s.scope}
                badges={serverBadges(s)}
                testId={`server-${s.name}`}
              />
            ))}
          </ListSection>

          <ListSection title="Built in" count={builtIn.length}>
            {builtIn.map((t) => (
              <ListRow
                key={t.name}
                active={pick?.kind === 'builtin' && pick.name === t.name}
                onClick={() => setPick({ kind: 'builtin', name: t.name })}
                icon={
                  <span className="plugin-tile plugin-tile--builtin">C</span>
                }
                title={t.name}
                subtitle={t.description}
                badges={[]}
                testId={`builtin-${t.name}`}
              />
            ))}
          </ListSection>
        </div>
      )}

      <div className="plugins-details" data-testid="plugin-details">
        {picked ? (
          <PluginDetails
            plugin={picked}
            onAllow={onAllow}
            accounts={accounts}
          />
        ) : pickedServer ? (
          <ServerDetails server={pickedServer} />
        ) : pickedTool ? (
          <BuiltInDetails tool={pickedTool} />
        ) : (
          <p className="plugins-empty">
            Pick a plugin or tool on the left to see what it adds.
          </p>
        )}
      </div>
    </div>
  );
}

type Badge = { text: string; tone: 'on' | 'off' | 'browser' | 'key' };

function pluginBadges(p: PluginView): Badge[] {
  return [
    ...(p.access === 'allowed'
      ? [{ text: 'On for agents', tone: 'on' } as const]
      : p.access === 'changed'
        ? [{ text: 'Changed: allow again', tone: 'key' } as const]
        : []),
    p.enabledInClaudeCode
      ? { text: 'On in Claude Code', tone: 'on' }
      : { text: 'Off in Claude Code', tone: 'off' },
    ...(p.servers.some((s) => s.browser)
      ? [{ text: 'Browser', tone: 'browser' } as const]
      : []),
  ];
}

function serverBadges(s: ToolServerView): Badge[] {
  return [
    { text: s.kind === 'online' ? 'Online' : 'Local program', tone: 'off' },
    ...(s.browser ? [{ text: 'Browser', tone: 'browser' } as const] : []),
  ];
}

function ListSection({
  title,
  count,
  children,
}: {
  title: string;
  count: number;
  children: React.ReactNode;
}) {
  if (count === 0) return null;
  return (
    <section className="plugins-section">
      <h3 className="plugins-section-title">
        {title} <span className="plugins-count">{count}</span>
      </h3>
      {children}
    </section>
  );
}

function ListRow({
  active,
  onClick,
  icon,
  title,
  version,
  subtitle,
  badges,
  testId,
}: {
  active: boolean;
  onClick: () => void;
  icon: React.ReactNode;
  title: string;
  version?: string;
  subtitle?: string;
  badges: Badge[];
  testId: string;
}) {
  return (
    <button
      type="button"
      className={`plugin-row${active ? ' active' : ''}`}
      aria-current={active ? 'true' : undefined}
      onClick={onClick}
      data-testid={testId}
    >
      {icon}
      <span className="plugin-row-text">
        <span className="plugin-row-title">
          {title}
          {version && <span className="plugin-version">{version}</span>}
        </span>
        {subtitle && <span className="plugin-row-subtitle">{subtitle}</span>}
        {badges.length > 0 && (
          <span className="plugin-badges">
            {badges.map((b) => (
              <span
                key={b.text}
                className={`plugin-badge plugin-badge--${b.tone}`}
              >
                {b.text}
              </span>
            ))}
          </span>
        )}
      </span>
    </button>
  );
}

function PluginIcon({
  plugin,
  large,
}: {
  plugin: PluginView;
  large?: boolean;
}) {
  return plugin.icon ? (
    <img
      className={`plugin-tile${large ? ' plugin-tile--large' : ''}`}
      src={plugin.icon}
      alt=""
    />
  ) : (
    <span
      className={`plugin-tile${large ? ' plugin-tile--large' : ''}`}
      aria-hidden="true"
    >
      {plugin.displayName.slice(0, 1).toUpperCase()}
    </span>
  );
}

function ServerIcon({ server }: { server: ToolServerView }) {
  return (
    <span className="plugin-tile plugin-tile--server" aria-hidden="true">
      {server.kind === 'online' ? (
        <GlobeIcon size={15} />
      ) : (
        <TerminalIcon size={15} />
      )}
    </span>
  );
}

// A tool server added outside plugins: agents here don't start those.
function NotRunningNote() {
  return (
    <p className="plugins-note" data-testid="not-running-note">
      Agents in this app don't use tool servers added outside plugins.
    </p>
  );
}

// Whether this app's agents may use the plugin, and the switch for it.
function AgentAccess({
  plugin: p,
  onAllow,
}: {
  plugin: PluginView;
  onAllow?: (id: string, allowed: boolean) => void;
}) {
  const on = p.access === 'allowed';
  const online = p.servers.filter((s) => s.kind === 'online');
  return (
    <section className="plugin-access" data-testid="plugin-access">
      <div className="plugin-access-row">
        <div>
          <h3 className="plugin-access-title">Agents in this app</h3>
          <p className="plugin-hint" data-testid="plugin-access-state">
            {on
              ? 'On for agents you start from now on. Agents already running keep what they started with.'
              : p.access === 'changed'
                ? 'It changed since you allowed it (an update), so agents don’t load it. Allow it again to use the new version.'
                : 'Off. Agents don’t load it.'}
          </p>
        </div>
        <button
          type="button"
          role="switch"
          aria-checked={on}
          aria-label={`Let agents use ${p.displayName}`}
          className={`switch${on ? ' switch--on' : ''}`}
          disabled={!onAllow}
          onClick={() => onAllow?.(p.id, !on)}
          data-testid="plugin-allow"
        >
          <span className="switch-knob" />
        </button>
      </div>
      {on && online.some((sv) => sv.signIn === 'signed-out') && (
        <p className="plugin-hint" data-testid="plugin-signin-note">
          Sign in to{' '}
          {online
            .filter((sv) => sv.signIn === 'signed-out')
            .map((sv) => sv.name)
            .join(', ')}{' '}
          below, so agents can use{' '}
          {online.filter((sv) => sv.signIn === 'signed-out').length === 1
            ? 'it'
            : 'them'}
          .
        </p>
      )}
    </section>
  );
}

function PluginDetails({
  plugin: p,
  onAllow,
  accounts,
}: {
  plugin: PluginView;
  onAllow?: (id: string, allowed: boolean) => void;
  accounts?: AccountActions;
}) {
  return (
    <article className="plugin-details">
      <header className="plugin-details-head">
        <PluginIcon plugin={p} large />
        <div>
          <h2 className="plugin-details-title">
            {p.displayName}
            {p.version && <span className="plugin-version">{p.version}</span>}
          </h2>
          <p className="plugin-details-meta">
            {[p.author, p.marketplace && `from ${p.marketplace}`]
              .filter(Boolean)
              .join(' · ')}
          </p>
          <span className="plugin-badges">
            {pluginBadges(p).map((b) => (
              <span
                key={b.text}
                className={`plugin-badge plugin-badge--${b.tone}`}
              >
                {b.text}
              </span>
            ))}
          </span>
        </div>
      </header>
      {p.description && <p className="plugin-details-desc">{p.description}</p>}
      <AgentAccess plugin={p} onAllow={onAllow} />
      {p.problem && <p className="plugins-note">{p.problem}</p>}

      {p.servers.length > 0 && (
        <DetailSection title="Tool servers" count={p.servers.length}>
          {p.servers.map((s) => (
            <ServerLine
              key={s.name}
              server={s}
              account={
                s.signIn ? { pluginId: p.id, actions: accounts } : undefined
              }
            />
          ))}
        </DetailSection>
      )}
      <PartsSection title="Skills" parts={p.skills} />
      <PartsSection title="Commands" parts={p.commands} prefix="/" />
      <PartsSection title="Agents" parts={p.agents} />
      {p.hooks.length > 0 && (
        <DetailSection title="Hooks" count={p.hooks.length}>
          <p className="plugin-hint">
            Run commands on these events, outside the folder lock:
          </p>
          <span className="plugin-badges">
            {p.hooks.map((event) => (
              <span key={event} className="plugin-badge plugin-badge--off">
                {event}
              </span>
            ))}
          </span>
        </DetailSection>
      )}
      <p className="plugin-folder">
        Installed in <code>{p.folder}</code>
        {p.homepage && (
          <>
            {' · '}
            <code>{p.homepage}</code>
          </>
        )}
      </p>
    </article>
  );
}

function ServerLine({
  server: s,
  account,
}: {
  server: ToolServerView;
  // An online server of a plugin agents may use: its sign-in.
  account?: { pluginId: string; actions?: AccountActions };
}) {
  return (
    <div className="plugin-server" data-testid={`server-line-${s.name}`}>
      <ServerIcon server={s} />
      <div className="plugin-server-text">
        <span className="plugin-row-title">{s.name}</span>
        <code className="plugin-server-runs">{s.runs}</code>
        <span className="plugin-badges">
          {serverBadges(s).map((b) => (
            <span
              key={b.text}
              className={`plugin-badge plugin-badge--${b.tone}`}
            >
              {b.text}
            </span>
          ))}
          {s.usesKey && (
            <span className="plugin-badge plugin-badge--key">Uses a key</span>
          )}
        </span>
        {account && (
          <ServerAccount
            server={s}
            pluginId={account.pluginId}
            actions={account.actions}
          />
        )}
      </div>
    </div>
  );
}

// An online server's sign-in: whether it answers with the app's sign-in,
// and the button to sign in (in the browser) or out.
function ServerAccount({
  server: s,
  pluginId,
  actions,
}: {
  server: ToolServerView;
  pluginId: string;
  actions?: AccountActions;
}) {
  const [check, setCheck] = useState<ServerCheck | 'checking'>();
  const [signingIn, setSigningIn] = useState(false);
  const [error, setError] = useState<string>();
  const runCheck = useCallback(() => {
    if (!actions) return;
    setCheck('checking');
    actions
      .check(pluginId, s.name)
      .then(setCheck)
      .catch((err: unknown) =>
        setCheck({
          status: 'failed',
          reason: err instanceof Error ? err.message : String(err),
        }),
      );
  }, [actions, pluginId, s.name]);
  // Again whenever the sign-in changes.
  useEffect(runCheck, [runCheck, s.signIn]);
  const signedIn =
    s.signIn === 'signed-in' &&
    !(typeof check === 'object' && check.status === 'needs-sign-in');
  const signInNow = () => {
    if (!actions) return;
    setSigningIn(true);
    setError(undefined);
    actions
      .signIn(pluginId, s.name)
      .then((result) => {
        if ('error' in result) setError(result.error);
      })
      .catch((err: unknown) =>
        setError(err instanceof Error ? err.message : String(err)),
      )
      .finally(() => {
        setSigningIn(false);
        actions.changed();
      });
  };
  const signOut = () => {
    if (!actions) return;
    setError(undefined);
    actions
      .signOut(pluginId, s.name)
      .catch(() => false)
      .finally(actions.changed);
  };
  const status = signingIn
    ? 'Finish signing in in your browser…'
    : check === 'checking'
      ? 'Checking…'
      : check?.status === 'connected'
        ? `Connected · ${check.tools} tool${check.tools === 1 ? '' : 's'}`
        : check?.status === 'needs-sign-in' || s.signIn === 'signed-out'
          ? 'Not signed in'
          : check?.status === 'failed'
            ? `Couldn’t connect: ${check.reason}`
            : signedIn
              ? 'Signed in'
              : 'Not signed in';
  const tone =
    check && typeof check === 'object' && check.status === 'connected'
      ? 'on'
      : check && typeof check === 'object' && check.status === 'failed'
        ? 'key'
        : 'off';
  return (
    <div className="server-account" data-testid={`server-account-${s.name}`}>
      <span
        className={`plugin-badge plugin-badge--${tone}`}
        data-testid="server-status"
      >
        {status}
      </span>
      {signedIn ? (
        <button
          type="button"
          className="server-account-button"
          onClick={signOut}
          disabled={!actions || signingIn}
          data-testid="server-sign-out"
        >
          Sign out
        </button>
      ) : (
        <button
          type="button"
          className="server-account-button server-account-button--primary"
          onClick={signInNow}
          disabled={!actions}
          data-testid="server-sign-in"
        >
          {signingIn ? 'Start again' : 'Sign in'}
        </button>
      )}
      {error && (
        <p className="plugin-hint server-account-error" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}

function ServerDetails({ server: s }: { server: ToolServerView }) {
  return (
    <article className="plugin-details">
      <header className="plugin-details-head">
        <span className="plugin-tile plugin-tile--large plugin-tile--server">
          {s.kind === 'online' ? (
            <GlobeIcon size={22} />
          ) : (
            <TerminalIcon size={22} />
          )}
        </span>
        <div>
          <h2 className="plugin-details-title">{s.name}</h2>
          <p className="plugin-details-meta">
            Tool server added in Claude Code
            {s.scope ? ` · ${s.scope}` : ''}
          </p>
        </div>
      </header>
      <p className="plugin-details-desc">
        {s.kind === 'online'
          ? 'An online service agents can call for tools.'
          : 'A program on this Mac that Claude Code starts to give agents more tools. It runs outside the folder lock.'}
      </p>
      <NotRunningNote />
      <DetailSection title="Connection" count={1}>
        <ServerLine server={s} />
      </DetailSection>
    </article>
  );
}

function BuiltInDetails({ tool: t }: { tool: BuiltInToolView }) {
  return (
    <article className="plugin-details">
      <header className="plugin-details-head">
        <span className="plugin-tile plugin-tile--large plugin-tile--builtin">
          <PuzzleIcon size={22} />
        </span>
        <div>
          <h2 className="plugin-details-title">{t.name}</h2>
          <p className="plugin-details-meta">Built in to Claude Code</p>
          <span className="plugin-badges">
            <span className="plugin-badge plugin-badge--on">
              Every agent has it
            </span>
          </span>
        </div>
      </header>
      <p className="plugin-details-desc">{t.description}</p>
      <DetailSection title="What it can reach here" count={1}>
        <p className="plugin-hint">{t.reach}</p>
      </DetailSection>
    </article>
  );
}

function DetailSection({
  title,
  count,
  children,
}: {
  title: string;
  count: number;
  children: React.ReactNode;
}) {
  return (
    <section className="plugin-details-section">
      <h3 className="plugins-section-title">
        {title} <span className="plugins-count">{count}</span>
      </h3>
      {children}
    </section>
  );
}

function PartsSection({
  title,
  parts,
  prefix = '',
}: {
  title: string;
  parts: PluginPart[];
  prefix?: string;
}) {
  if (parts.length === 0) return null;
  return (
    <DetailSection title={title} count={parts.length}>
      <ul className="plugin-parts">
        {parts.map((part) => (
          <li key={part.name}>
            <code>
              {prefix}
              {part.name}
            </code>
            {part.description && <span>{part.description}</span>}
          </li>
        ))}
      </ul>
    </DetailSection>
  );
}
