import { useEffect, useState } from 'react';
import {
  EFFORT_LABEL,
  findModelOption,
  supportedEffortsFor,
  withCurrentModel,
} from '../shared/models';
import {
  type AuthState,
  type EffortLevel,
  MAX_AGENTS_LIMIT,
  type Mode,
  type ModelOption,
  type Settings as SettingsState,
  type Theme,
  UI_SCALES,
} from '../shared/types';
import { MODE_NAME } from './AgentCard';
import { Segmented } from './Segmented';
import { XIcon } from './icons';

// Bypass is never global: it is set on one card at a time.
const GLOBAL_MODES: Mode[] = ['manual', 'acceptEdits', 'auto'];

const THEME_OPTIONS: { value: Theme; label: string }[] = [
  { value: 'system', label: 'System' },
  { value: 'light', label: 'Light' },
  { value: 'dark', label: 'Dark' },
];
const SCALE_OPTIONS = UI_SCALES.map((value) => ({
  value,
  label: `${Math.round(value * 100)}%`,
}));

// The Settings panel. Changes are saved to the config file at once and apply
// to the next agent started.
export function Settings({
  auth,
  settings,
  globalMode,
  availableModels,
  onClose,
}: {
  auth: AuthState;
  settings: SettingsState;
  globalMode: Mode;
  availableModels: ModelOption[];
  onClose?: () => void;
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
  const [accountPending, setAccountPending] = useState(false);

  const runAccountAction = async (work: () => Promise<void>) => {
    setAccountPending(true);
    try {
      await work();
    } finally {
      setAccountPending(false);
    }
  };

  const orchSelected =
    findModelOption(availableModels, settings.orchestratorModel)?.id ??
    settings.orchestratorModel ??
    '';
  const orchModels = withCurrentModel(
    availableModels,
    settings.orchestratorModel,
  );
  const orchEfforts = supportedEffortsFor(
    availableModels,
    orchSelected || undefined,
  );
  const safeOrchEffort =
    settings.orchestratorEffort &&
    orchEfforts.includes(settings.orchestratorEffort)
      ? settings.orchestratorEffort
      : '';

  const agentSelected = settings.agentModel
    ? (findModelOption(availableModels, settings.agentModel)?.id ??
      settings.agentModel)
    : '';
  const agentModels = withCurrentModel(availableModels, settings.agentModel);
  const agentEfforts = supportedEffortsFor(
    availableModels,
    agentSelected || undefined,
  );
  const safeAgentEffort =
    settings.agentEffort && agentEfforts.includes(settings.agentEffort)
      ? settings.agentEffort
      : '';

  const changeOrchestratorModel = (model: string) => {
    const nextEfforts = supportedEffortsFor(availableModels, model);
    const keepEffort =
      settings.orchestratorEffort &&
      nextEfforts.includes(settings.orchestratorEffort);
    window.api.saveSettings({
      orchestratorModel: model,
      ...(settings.orchestratorEffort && !keepEffort
        ? { orchestratorEffort: null }
        : {}),
    });
  };

  const changeAgentModel = (raw: string) => {
    const model = raw || null;
    const nextEfforts = supportedEffortsFor(
      availableModels,
      model ?? undefined,
    );
    const keepEffort =
      settings.agentEffort && nextEfforts.includes(settings.agentEffort);
    window.api.saveSettings({
      agentModel: model,
      ...(settings.agentEffort && !keepEffort ? { agentEffort: null } : {}),
    });
  };

  return (
    <section className="settings" data-testid="settings" aria-label="Settings">
      <div className="settings-header">
        <div>
          <h2 className="settings-title">Settings</h2>
          <p className="settings-subtitle">
            Changes save automatically and apply to new subagents.
          </p>
        </div>
        {onClose && (
          <button
            type="button"
            className="icon-close-btn"
            onClick={onClose}
            aria-label="Close settings"
            data-testid="settings-close"
          >
            <XIcon size={15} />
          </button>
        )}
      </div>

      <div className="settings-group">
        <h3 className="settings-group-title">Account</h3>
        <div className="setting-row setting-provider">
          <span className="setting-name">Account</span>
          <div className="setting-control-stack">
            <div className="provider-summary-row">
              <span className="provider-summary" data-testid="provider-info">
                <strong>Claude</strong>
                {auth.plan && (
                  <span className="provider-badge">{auth.plan}</span>
                )}
                {auth.account && <span className="muted">{auth.account}</span>}
              </span>
              <div className="setting-actions">
                <button
                  type="button"
                  className="secondary-button danger"
                  disabled={accountPending}
                  onClick={() =>
                    void runAccountAction(() => window.api.signOut())
                  }
                  data-testid="sign-out"
                >
                  Sign out
                </button>
              </div>
            </div>
            <p className="setting-help">
              Uses its own Claude sign-in inside ~/.voice-orchestrator, separate
              from your global Claude login.
            </p>
          </div>
        </div>
      </div>

      <div className="settings-group">
        <h3 className="settings-group-title">Appearance</h3>
        <div className="setting-row">
          <span className="setting-name">Theme</span>
          <div className="setting-control-stack">
            <Segmented
              label="Theme"
              options={THEME_OPTIONS}
              value={settings.theme}
              onChange={(theme) => window.api.saveSettings({ theme })}
              testId="theme"
            />
            <p className="setting-help">
              System follows your Mac's light or dark mode.
            </p>
          </div>
        </div>
        <div className="setting-row">
          <span className="setting-name">UI size</span>
          <div className="setting-control-stack">
            <Segmented
              label="UI size"
              options={SCALE_OPTIONS}
              value={settings.uiScale}
              onChange={(uiScale) => window.api.saveSettings({ uiScale })}
              testId="ui-scale"
            />
            <p className="setting-help">
              Everything in the window, code view included. Cmd + and Cmd − zoom
              too, until the app restarts.
            </p>
          </div>
        </div>
      </div>

      <div className="settings-group">
        <h3 className="settings-group-title">Limits</h3>
        <label className="setting-row">
          <span className="setting-name">Agents at once</span>
          <div className="setting-control-stack">
            <div className="setting-inline">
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
            </div>
            <p className="setting-help">
              Each agent runs in its own process. At the limit, the agent
              finished the longest ago is closed to make room; if every agent is
              still working, a new one is refused.
            </p>
          </div>
        </label>

        <label className="setting-row">
          <span className="setting-name">Global mode</span>
          <div className="setting-control-stack">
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
            <p className="setting-help">
              The mode agents get unless their card or project sets one.
            </p>
          </div>
        </label>
      </div>

      <div className="settings-group">
        <h3 className="settings-group-title">Default Models &amp; Thinking</h3>
        <div className="setting-row">
          <span className="setting-name">Orchestrator</span>
          <div className="setting-control-stack">
            <div className="setting-models">
              <select
                value={orchSelected}
                onChange={(event) =>
                  changeOrchestratorModel(event.target.value)
                }
                aria-label="Orchestrator model"
                data-testid="orchestrator-model"
              >
                {orchModels.map((model) => (
                  <option key={model.id} value={model.id}>
                    {model.name}
                  </option>
                ))}
              </select>
              {orchEfforts.length > 0 && (
                <select
                  value={safeOrchEffort}
                  onChange={(event) =>
                    window.api.saveSettings({
                      orchestratorEffort:
                        (event.target.value as EffortLevel) || null,
                    })
                  }
                  aria-label="Orchestrator thinking effort"
                  data-testid="orchestrator-effort"
                >
                  <option value="">Default thinking</option>
                  {orchEfforts.map((level) => (
                    <option key={level} value={level}>
                      {EFFORT_LABEL[level]}
                    </option>
                  ))}
                </select>
              )}
            </div>
            <p className="setting-help">
              Default model and thinking effort for the orchestrator.
            </p>
          </div>
        </div>

        <div className="setting-row">
          <span className="setting-name">Default agent</span>
          <div className="setting-control-stack">
            <div className="setting-models">
              <select
                value={agentSelected}
                onChange={(event) => changeAgentModel(event.target.value)}
                aria-label="Default agent model"
                data-testid="default-agent-model"
              >
                <option value="">Claude Code default</option>
                {agentModels.map((model) => (
                  <option key={model.id} value={model.id}>
                    {model.name}
                  </option>
                ))}
              </select>
              {agentEfforts.length > 0 && (
                <select
                  value={safeAgentEffort}
                  onChange={(event) =>
                    window.api.saveSettings({
                      agentEffort: (event.target.value as EffortLevel) || null,
                    })
                  }
                  aria-label="Default agent thinking effort"
                  data-testid="default-agent-effort"
                >
                  <option value="">Default thinking</option>
                  {agentEfforts.map((level) => (
                    <option key={level} value={level}>
                      {EFFORT_LABEL[level]}
                    </option>
                  ))}
                </select>
              )}
            </div>
            <p className="setting-help">
              Default model and thinking effort for newly started agents.
            </p>
          </div>
        </div>
      </div>
    </section>
  );
}
