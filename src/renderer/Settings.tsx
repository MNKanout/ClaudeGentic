import { useEffect, useState } from 'react';
import {
  MAX_AGENTS_LIMIT,
  type Mode,
  type Settings as SettingsState,
} from '../shared/types';
import { MODE_NAME } from './AgentCard';

// Bypass is never global: it is set on one card at a time.
const GLOBAL_MODES: Mode[] = ['manual', 'acceptEdits', 'auto'];

// The Settings panel. Changes are saved to the config file at once and apply
// to the next agent started.
export function Settings({
  settings,
  globalMode,
}: {
  settings: SettingsState;
  globalMode: Mode;
}) {
  // The slider moves freely; the value is saved once it stops moving.
  const [maxAgents, setMaxAgents] = useState(settings.maxAgents);
  useEffect(() => setMaxAgents(settings.maxAgents), [settings.maxAgents]);
  useEffect(() => {
    if (maxAgents === settings.maxAgents) return;
    const timer = setTimeout(() => window.api.saveSettings({ maxAgents }), 300);
    return () => clearTimeout(timer);
  }, [maxAgents, settings.maxAgents]);
  // Why the last folder picked was refused.
  const [folderProblem, setFolderProblem] = useState<string>();
  const changeFolder = async () =>
    setFolderProblem(await window.api.pickWorkspace());

  return (
    <section className="settings" data-testid="settings">
      <div className="setting">
        <span className="setting-name">Workspace</span>
        <code className="setting-path" data-testid="workspace">
          {settings.workspace}
        </code>
        <button
          type="button"
          onClick={() => void changeFolder()}
          data-testid="change-workspace"
        >
          Change folder…
        </button>
      </div>
      {folderProblem && (
        <p className="error" data-testid="workspace-problem">
          {folderProblem}
        </p>
      )}
      <p className="setting-help">
        Agents work in this folder, or in a project folder inside it, and can't
        read or change anything else in your home folder, in any mode. Changing
        it stops the agents that are running.
      </p>
      <label className="setting">
        <span className="setting-name">Agents at once</span>
        <input
          type="range"
          min={1}
          max={MAX_AGENTS_LIMIT}
          step={1}
          value={maxAgents}
          onChange={(event) => setMaxAgents(Number(event.target.value))}
          data-testid="max-agents"
        />
        <output className="setting-value">{maxAgents}</output>
      </label>
      <p className="setting-help">
        Each agent is its own Claude Code process. At the limit, the agent
        finished the longest ago is closed to make room; if every agent is still
        working, a new one is refused.
      </p>
      <label className="setting">
        <span className="setting-name">Global mode</span>
        <select
          value={globalMode}
          onChange={(event) =>
            window.api.setGlobalMode(event.target.value as Mode)
          }
          data-testid="global-mode"
        >
          {GLOBAL_MODES.map((mode) => (
            <option key={mode} value={mode}>
              {MODE_NAME[mode]}
            </option>
          ))}
        </select>
      </label>
      <p className="setting-help">
        The mode agents get unless their card or project sets one.
      </p>
    </section>
  );
}
