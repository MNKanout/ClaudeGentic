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
  type SpeechToText,
  type Theme,
  UI_SCALES,
  type VoiceSetupState,
} from '../shared/types';
import {
  DEFAULT_LOCAL_EXTRAS,
  LOCAL_EXTRAS,
  type LocalExtras,
} from '../shared/localExtras';
import { MODE_NAME } from './AgentCard';
import { Dropdown } from './Dropdown';
import { Segmented } from './Segmented';
import { Stepper } from './Stepper';
import { XIcon } from './icons';
import { setupPercent } from './VoiceSetup';

// Bypass is never global: it is set on one card at a time.
const GLOBAL_MODES: Mode[] = ['manual', 'acceptEdits', 'auto'];

const THEME_OPTIONS: { value: Theme; label: string }[] = [
  { value: 'system', label: 'System' },
  { value: 'light', label: 'Light' },
  { value: 'dark', label: 'Dark' },
];
const STT_OPTIONS: { value: SpeechToText; label: string }[] = [
  { value: 'parakeet', label: 'Parakeet' },
  { value: 'whisper', label: 'Whisper' },
];
const effortOptions = (levels: EffortLevel[]) => [
  { value: '', label: 'Default thinking' },
  ...levels.map((level) => ({ value: level, label: EFFORT_LABEL[level] })),
];
const SCALE_OPTIONS = UI_SCALES.map((value) => ({
  value,
  label: `${Math.round(value * 100)}%`,
}));

function setupLabel(setup: VoiceSetupState): string {
  switch (setup.status) {
    case 'ready':
      return 'Ready';
    case 'needed':
      return 'Not set up';
    case 'error':
      return 'Failed';
    case 'running': {
      const percent = setupPercent(setup);
      return percent === undefined ? 'Installing…' : `Downloading ${percent}%`;
    }
    default:
      return 'Checking…';
  }
}

// The Settings panel. Changes are saved to the config file at once and apply
// to the next agent started.
export function Settings({
  auth,
  settings,
  globalMode,
  availableModels,
  voiceSetup,
  onClose,
}: {
  auth: AuthState;
  settings: SettingsState;
  globalMode: Mode;
  availableModels: ModelOption[];
  voiceSetup: VoiceSetupState;
  onClose?: () => void;
}) {
  // Clicks on − and + add up; the value is saved once they stop.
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

  const localExtras: LocalExtras = settings.localExtras ?? DEFAULT_LOCAL_EXTRAS;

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
            Changes save automatically and apply to new mini bosses.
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
              Uses its own Claude sign-in inside ~/.claudegentic, separate from
              your global Claude login.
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
        <h3 className="settings-group-title">Voice</h3>
        <div className="setting-row">
          <span className="setting-name">Speech recognition</span>
          <div className="setting-control-stack">
            <Segmented
              label="Speech recognition"
              options={STT_OPTIONS}
              value={settings.speechToText}
              onChange={(speechToText) =>
                window.api.saveSettings({ speechToText })
              }
              testId="speech-to-text"
            />
            <p className="setting-help">
              Parakeet is much faster. Whisper is the earlier model. Switching
              restarts voice (about 10 seconds). Each model is downloaded in the
              voice setup (Parakeet about 2.5 GB, Whisper about 1.6 GB).
            </p>
          </div>
        </div>
        <div className="setting-row">
          <span className="setting-name">Voice setup</span>
          <div className="setting-control-stack">
            <div className="provider-summary-row">
              <span
                className="provider-summary"
                data-testid="voice-setup-status"
              >
                {setupLabel(voiceSetup)}
              </span>
              {(voiceSetup.status === 'needed' ||
                voiceSetup.status === 'error' ||
                voiceSetup.status === 'ready') && (
                <div className="setting-actions">
                  <button
                    type="button"
                    className="secondary-button"
                    onClick={() => void window.api.startVoiceSetup()}
                    data-testid={
                      voiceSetup.status === 'ready'
                        ? 'voice-setup-repair'
                        : 'voice-setup-start'
                    }
                  >
                    {voiceSetup.status === 'ready' ? 'Repair' : 'Set up voice'}
                  </button>
                </div>
              )}
            </div>
            <p className="setting-help">
              The speech models and Python packages voice runs on, on this Mac
              only (about 4 GB). Repair checks every file again, and downloads
              again what is missing or damaged.
            </p>
          </div>
        </div>
      </div>

      <div className="settings-group">
        <h3 className="settings-group-title">Limits</h3>
        <div className="setting-row">
          <span className="setting-name">Agents at once</span>
          <div className="setting-control-stack">
            <Stepper
              label="Agents at once"
              value={maxAgents}
              min={1}
              max={MAX_AGENTS_LIMIT}
              onChange={setMaxAgents}
              testId="max-agents"
            />
            <p className="setting-help">
              Each agent runs in its own process. At the limit, the agent
              finished the longest ago is closed to make room; if every agent is
              still working, a new one is refused.
            </p>
          </div>
        </div>

        <div className="setting-row">
          <span className="setting-name">Default mode for new agents</span>
          <div className="setting-control-stack">
            <Dropdown
              label="Default mode for new agents"
              value={globalMode}
              onChange={(value) => window.api.setGlobalMode(value as Mode)}
              options={GLOBAL_MODES.map((mode) => ({
                value: mode,
                label: MODE_NAME[mode],
              }))}
              testId="global-mode"
            />
            <p className="setting-help">
              New agents and their helpers start in it unless their project sets
              one. Running agents without a mode of their own switch too, and a
              stricter choice brings looser running agents down to it.
            </p>
          </div>
        </div>
      </div>

      <div className="settings-group">
        <h3 className="settings-group-title">Default Models &amp; Thinking</h3>
        <div className="setting-row">
          <span className="setting-name">Orchestrator</span>
          <div className="setting-control-stack">
            <div className="setting-models">
              <Dropdown
                label="Orchestrator model"
                value={orchSelected}
                onChange={changeOrchestratorModel}
                options={orchModels.map((model) => ({
                  value: model.id,
                  label: model.name,
                }))}
                testId="orchestrator-model"
              />
              {orchEfforts.length > 0 && (
                <Dropdown
                  label="Orchestrator thinking effort"
                  value={safeOrchEffort}
                  onChange={(value) =>
                    window.api.saveSettings({
                      orchestratorEffort: (value as EffortLevel) || null,
                    })
                  }
                  options={effortOptions(orchEfforts)}
                  testId="orchestrator-effort"
                />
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
              <Dropdown
                label="Default agent model"
                value={agentSelected}
                onChange={changeAgentModel}
                options={[
                  { value: '', label: 'Claude Code default' },
                  ...agentModels.map((model) => ({
                    value: model.id,
                    label: model.name,
                  })),
                ]}
                testId="default-agent-model"
              />
              {agentEfforts.length > 0 && (
                <Dropdown
                  label="Default agent thinking effort"
                  value={safeAgentEffort}
                  onChange={(value) =>
                    window.api.saveSettings({
                      agentEffort: (value as EffortLevel) || null,
                    })
                  }
                  options={effortOptions(agentEfforts)}
                  testId="default-agent-effort"
                />
              )}
            </div>
            <p className="setting-help">
              Default model and thinking effort for newly started agents.
            </p>
          </div>
        </div>
      </div>

      <div className="settings-group">
        <h3 className="settings-group-title">Local models</h3>
        <p className="setting-help" data-testid="local-extras-intro">
          Local agents start lean to keep their prompt small. Turn on extras
          they should have. Applies to agents started after the change. A lean
          local agent starts at about 5k tokens (Claude mode: about 14k).
        </p>
        {LOCAL_EXTRAS.map((extra) => {
          const on = localExtras[extra.key];
          return (
            <div className="setting-row" key={extra.key}>
              <span className="setting-name">{extra.label}</span>
              <div className="setting-control-stack">
                <div className="provider-summary-row">
                  <p className="setting-help">
                    {extra.description}{' '}
                    <span className="muted">{extra.size}</span>
                  </p>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={on}
                    aria-label={extra.label}
                    className={`switch${on ? ' switch--on' : ''}`}
                    onClick={() =>
                      window.api.saveSettings({
                        localExtras: { [extra.key]: !on },
                      })
                    }
                    data-testid={`local-extra-${extra.key}`}
                  >
                    <span className="switch-knob" />
                  </button>
                </div>
              </div>
            </div>
          );
        })}
      </div>
    </section>
  );
}
