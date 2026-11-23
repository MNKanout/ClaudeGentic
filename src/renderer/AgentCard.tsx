import { useState } from 'react';
import type {
  AgentView,
  EffortLevel,
  Mode,
  ModelOption,
} from '../shared/types';
import {
  EFFORT_LABEL,
  findModelOption,
  modelDisplayName,
  supportedEffortsFor,
  withCurrentModel,
} from '../shared/models';

export const MODE_NAME: Record<Mode, string> = {
  manual: 'Manual',
  acceptEdits: 'Accept edits',
  auto: 'Auto',
  bypass: 'Bypass',
};

const MODES: Mode[] = ['manual', 'acceptEdits', 'auto', 'bypass'];
// The select's value for "no override of its own".
const INHERIT = 'inherit';

const time = (t: number) =>
  new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

// Clicks on the card's own controls, near Allow and Deny, and text
// selections don't target it.
const CONTROLS =
  'button, select, option, label, input, textarea, a, pre, .approval, .confirm';

export function AgentCard({
  agent,
  targeted,
  availableModels,
  defaultModel,
  defaultEffort,
}: {
  agent: AgentView;
  // The user is talking to this agent.
  targeted: boolean;
  availableModels: ModelOption[];
  defaultModel?: string;
  defaultEffort?: EffortLevel;
}) {
  // Bypass waiting for the confirm step: chosen, or as the default the card
  // would go back to (a project set to Bypass in the config file).
  const [confirmBypass, setConfirmBypass] = useState<
    false | 'bypass' | 'default'
  >(false);
  const recent = agent.activity.slice(-6).reverse();

  // A click on the card talks to this agent; another click stops.
  const toggleTarget = () =>
    window.api.setTarget(targeted ? undefined : agent.project);
  const onCardClick = (event: React.MouseEvent) => {
    if ((event.target as Element).closest(CONTROLS)) return;
    if (window.getSelection()?.toString()) return;
    toggleTarget();
  };

  const choose = (value: string) => {
    if (value === 'bypass') return setConfirmBypass('bypass');
    if (value === INHERIT && agent.defaultMode === 'bypass')
      return setConfirmBypass('default');
    setConfirmBypass(false);
    window.api.setAgentMode(
      agent.project,
      value === INHERIT ? undefined : (value as Mode),
    );
  };

  const models = withCurrentModel(availableModels, agent.model);
  const resolvedAgentModel = agent.model
    ? (findModelOption(models, agent.model)?.id ?? agent.model)
    : undefined;
  const resolvedDefaultModel = defaultModel
    ? (findModelOption(models, defaultModel)?.id ?? defaultModel)
    : undefined;
  const modelValue =
    resolvedAgentModel === resolvedDefaultModel
      ? INHERIT
      : (resolvedAgentModel ?? INHERIT);
  const efforts = supportedEffortsFor(models, resolvedAgentModel);
  const usableDefaultEffort =
    defaultEffort && efforts.includes(defaultEffort)
      ? defaultEffort
      : undefined;
  const safeAgentEffort =
    agent.effort && efforts.includes(agent.effort) ? agent.effort : undefined;
  const effortValue =
    safeAgentEffort === usableDefaultEffort
      ? INHERIT
      : (safeAgentEffort ?? INHERIT);

  const changeModel = (value: string) => {
    const nextModel = value === INHERIT ? undefined : value;
    const effectiveModel = nextModel ?? defaultModel;
    const nextEfforts = supportedEffortsFor(models, effectiveModel);
    const keepEffort = agent.effort && nextEfforts.includes(agent.effort);
    window.api.setAgentModel(
      agent.project,
      nextModel,
      agent.effort && !keepEffort ? null : undefined,
    );
  };

  const changeEffort = (value: string) => {
    window.api.setAgentModel(
      agent.project,
      agent.model,
      value === INHERIT ? null : (value as EffortLevel),
    );
  };

  return (
    <article
      className={`card${targeted ? ' targeted' : ''}`}
      data-testid={`card-${agent.project}`}
      onClick={onCardClick}
      title={
        targeted
          ? 'Talking to this agent. Click to go back to the orchestrator.'
          : 'Click to talk to this agent directly.'
      }
    >
      <header>
        <h2>{agent.project}</h2>
        <span className={`status status-${agent.status}`}>{agent.status}</span>
      </header>
      <button
        type="button"
        className="target-toggle"
        aria-pressed={targeted}
        onClick={toggleTarget}
        data-testid="target"
      >
        {targeted ? 'Talking to it' : 'Talk to it'}
      </button>
      <label className={`mode-control mode-${agent.mode}`}>
        Mode
        <select
          value={agent.modeSource === 'agent' ? agent.mode : INHERIT}
          onChange={(event) => choose(event.target.value)}
          data-testid="agent-mode"
        >
          <option value={INHERIT}>
            Default ({MODE_NAME[agent.defaultMode]})
          </option>
          {MODES.map((mode) => (
            <option key={mode} value={mode}>
              {MODE_NAME[mode]}
              {mode === 'bypass' ? '…' : ''}
            </option>
          ))}
        </select>
        {agent.mode === 'bypass' && <span className="badge">Bypass</span>}
      </label>
      <div className="card-models">
        <label className="mode-control">
          Model
          <select
            value={modelValue}
            onChange={(event) => changeModel(event.target.value)}
            data-testid="agent-model"
          >
            <option value={INHERIT}>
              Default ({modelDisplayName(models, defaultModel)})
            </option>
            {models.map((model) => (
              <option key={model.id} value={model.id}>
                {model.name}
              </option>
            ))}
          </select>
        </label>
        {efforts.length > 0 && (
          <label className="mode-control">
            Thinking
            <select
              value={effortValue}
              onChange={(event) => changeEffort(event.target.value)}
              data-testid="agent-effort"
            >
              <option value={INHERIT}>
                Default
                {usableDefaultEffort
                  ? ` (${EFFORT_LABEL[usableDefaultEffort]})`
                  : ''}
              </option>
              {efforts.map((level) => (
                <option key={level} value={level}>
                  {EFFORT_LABEL[level]}
                </option>
              ))}
            </select>
          </label>
        )}
      </div>
      {confirmBypass && (
        <div className="confirm" data-testid="bypass-confirm">
          <p>
            Bypass lets this agent run anything without asking, until you change
            it back.
          </p>
          <button
            type="button"
            className="danger"
            onClick={() => {
              setConfirmBypass(false);
              window.api.setAgentMode(
                agent.project,
                confirmBypass === 'bypass' ? 'bypass' : undefined,
                true,
              );
            }}
            data-testid="bypass-yes"
          >
            Switch to Bypass
          </button>
          <button
            type="button"
            onClick={() => setConfirmBypass(false)}
            data-testid="bypass-cancel"
          >
            Cancel
          </button>
        </div>
      )}
      {agent.approvals.map((approval) => (
        <div key={approval.id} className="approval" data-testid="approval">
          <p>Wants to {approval.action}:</p>
          {approval.extras && (
            <p className="extras" data-testid="approval-extras">
              With {approval.extras}
            </p>
          )}
          <pre data-testid="approval-full">{approval.full}</pre>
          <button
            type="button"
            onClick={() =>
              window.api.answerApproval(agent.project, approval.id, true)
            }
            data-testid="approval-allow"
          >
            Allow
          </button>
          <button
            type="button"
            onClick={() =>
              window.api.answerApproval(agent.project, approval.id, false)
            }
            data-testid="approval-deny"
          >
            Deny
          </button>
        </div>
      ))}
      {agent.error && <p className="error">{agent.error}</p>}
      <ul className="activity">
        {recent.map((entry, i) => (
          <li key={`${entry.time}-${i}`}>
            <time>{time(entry.time)}</time> {entry.text}
          </li>
        ))}
      </ul>
    </article>
  );
}
