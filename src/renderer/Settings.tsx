import { useEffect, useState } from 'react';
import {
  type AuthState,
  type EffortLevel,
  MAX_AGENTS_LIMIT,
  type Mode,
  type ModelOption,
  type Provider,
  type Settings as SettingsState,
} from '../shared/types';
import {
  EFFORT_LABEL,
  findModelOption,
  supportedEffortsFor,
  withCurrentModel,
} from '../shared/models';
import { MODE_NAME } from './AgentCard';

// Bypass is never global: it is set on one card at a time.
const GLOBAL_MODES: Mode[] = ['manual', 'acceptEdits', 'auto'];

const PROVIDER_NAME: Record<Provider, string> = {
  claude: 'Claude',
  antigravity: 'Google (Antigravity)',
};

// The Settings panel. Changes are saved to the config file at once and apply
// to the next agent started.
export function Settings({
  auth,
  settings,
  globalMode,
  availableModels,
}: {
  auth: AuthState;
  settings: SettingsState;
  globalMode: Mode;
  availableModels: ModelOption[];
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
  const [accountPending, setAccountPending] = useState(false);
  const changeFolder = async () =>
    setFolderProblem(await window.api.pickWorkspace());

  const runAccountAction = async (work: () => Promise<void>) => {
    setAccountPending(true);
    try {
      await work();
    } finally {
      setAccountPending(false);
    }
  };

  const provider = auth.provider ?? 'claude';
  const otherProvider: Provider =
    provider === 'claude' ? 'antigravity' : 'claude';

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
    <section className="settings" data-testid="settings">
      <div className="setting setting-provider">
        <span className="setting-name">Account</span>
        <span className="provider-summary" data-testid="provider-info">
          <strong>{PROVIDER_NAME[provider]}</strong>
          {auth.plan && <span className="provider-badge">{auth.plan}</span>}
          {auth.account && <span className="muted">{auth.account}</span>}
        </span>
        <div className="setting-actions">
          <button
            type="button"
            className="secondary-button"
            disabled={accountPending}
            onClick={() =>
              void runAccountAction(() =>
                window.api.switchProvider(otherProvider),
              )
            }
            data-testid="switch-provider"
          >
            Switch to {PROVIDER_NAME[otherProvider]}
          </button>
          <button
            type="button"
            className="secondary-button danger"
            disabled={accountPending}
            onClick={() => void runAccountAction(() => window.api.signOut())}
            data-testid="sign-out"
          >
            Sign out
          </button>
        </div>
      </div>
      <p className="setting-help">
        Uses a standalone subscription sign-in inside ~/.voice-orchestrator,
        separate from your global settings.
      </p>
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
        Each agent runs in its own process. At the limit, the agent finished the
        longest ago is closed to make room; if every agent is still working, a
        new one is refused.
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
      <div className="setting setting-models">
        <span className="setting-name">Orchestrator</span>
        <select
          value={orchSelected}
          onChange={(event) => changeOrchestratorModel(event.target.value)}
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
                orchestratorEffort: (event.target.value as EffortLevel) || null,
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
        Default model and thinking effort for the orchestrator on{' '}
        {PROVIDER_NAME[provider]}.
      </p>
      <div className="setting setting-models">
        <span className="setting-name">Default agent</span>
        <select
          value={agentSelected}
          onChange={(event) => changeAgentModel(event.target.value)}
          aria-label="Default agent model"
          data-testid="default-agent-model"
        >
          <option value="">Provider default</option>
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
        Default model and thinking effort for newly started agents on{' '}
        {PROVIDER_NAME[provider]}.
      </p>
    </section>
  );
}
