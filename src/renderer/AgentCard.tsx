import { Avatar, avatarState } from './Avatar';
import { Dropdown } from './Dropdown';
import { useState } from 'react';
import {
  EFFORT_LABEL,
  findModelOption,
  modelDisplayName,
  supportedEffortsFor,
  withCurrentModel,
} from '../shared/models';
import type {
  AgentStatus,
  AgentView,
  EffortLevel,
  Mode,
  ModelOption,
} from '../shared/types';
import {
  AlertIcon,
  MessageIcon,
  SlidersIcon,
  StopIcon,
  TerminalIcon,
} from './icons';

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
  'button, select, option, label, input, textarea, a, pre, .approval, .confirm, .card-drawer';

function statusLabel(status: AgentStatus, hasResult: boolean): string {
  switch (status) {
    case 'starting':
      return 'Starting';
    case 'working':
      return 'Working';
    case 'idle':
      return hasResult ? 'Done' : 'Idle';
    case 'error':
      return 'Error';
    case 'stopped':
      return 'Stopped';
  }
}

export function AgentCard({
  agent,
  targeted,
  availableModels,
  defaultModel,
  defaultEffort,
  defaultShowControls = false,
  defaultShowLogs = false,
  inFlow = false,
}: {
  agent: AgentView;
  // The user is talking to this agent.
  targeted: boolean;
  availableModels: ModelOption[];
  defaultModel?: string;
  defaultEffort?: EffortLevel;
  defaultShowControls?: boolean;
  defaultShowLogs?: boolean;
  // The card sits beside the Flow, whose nodes pick who you talk to. There a
  // stray click on the card (its mode chip, its task) must never send the
  // chat back Home, so the card itself can only start talking to its agent.
  inFlow?: boolean;
}) {
  // Bypass waiting for the confirm step: chosen, or as the default the card
  // would go back to (a project set to Bypass in the config file).
  const [confirmBypass, setConfirmBypass] = useState<
    false | 'bypass' | 'default'
  >(false);
  const [showControls, setShowControls] = useState(defaultShowControls);
  const [showLogs, setShowLogs] = useState(defaultShowLogs);

  const hasApproval = agent.approvals.length > 0;
  const isRunning = agent.status === 'working' || agent.status === 'starting';
  // A stopped card is read-only, like an archived session: its result and
  // log stay, and Start again is the only action.
  const stopped = agent.status === 'stopped' || agent.status === 'error';
  const suffix =
    agent.id !== agent.project
      ? agent.id.startsWith(`${agent.project}#`)
        ? agent.id.slice(agent.project.length)
        : agent.id
      : undefined;

  // A click on the card talks to this agent; another click stops.
  const toggleTarget = () =>
    window.api.setTarget(targeted ? undefined : { agent: agent.id });
  const onCardClick = (event: React.MouseEvent) => {
    if (stopped || inFlow) return;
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
      agent.id,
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

  const effectiveModelId = resolvedAgentModel ?? resolvedDefaultModel;
  const effectiveEffort =
    efforts.length > 0 ? (safeAgentEffort ?? usableDefaultEffort) : undefined;
  const modelMetaLabel = effectiveModelId
    ? modelDisplayName(models, effectiveModelId)
    : undefined;

  const changeModel = (value: string) => {
    const nextModel = value === INHERIT ? undefined : value;
    const effectiveModel = nextModel ?? defaultModel;
    const nextEfforts = supportedEffortsFor(models, effectiveModel);
    const keepEffort = agent.effort && nextEfforts.includes(agent.effort);
    window.api.setAgentModel(
      agent.id,
      nextModel,
      agent.effort && !keepEffort ? null : undefined,
    );
  };

  const changeEffort = (value: string) => {
    window.api.setAgentModel(
      agent.id,
      agent.model,
      value === INHERIT ? null : (value as EffortLevel),
    );
  };

  const logs = agent.activity.slice(-30).reverse();
  // What it's doing right now: its latest tool call or words.
  const now = isRunning
    ? agent.activity
        .filter((e) => e.kind === 'tool' || e.kind === 'agent')
        .at(-1)?.text
    : undefined;

  return (
    <article
      className={`card${targeted ? ' targeted' : ''}${
        hasApproval ? ' needs-approval' : ''
      }${stopped ? ' stopped' : ''}`}
      data-testid={`card-${agent.id}`}
      onClick={onCardClick}
      title={
        stopped && agent.restored
          ? 'Kept from before the app restarted. Write to its chat to go on.'
          : stopped
            ? 'This agent has stopped. Start it again to give it more work.'
            : inFlow
              ? undefined
              : targeted
                ? 'Talking to this agent. Click to go back to the orchestrator.'
                : 'Click to talk to this agent directly.'
      }
    >
      <header className="card-header">
        <div className="card-identity">
          <Avatar
            id={agent.id}
            state={avatarState(agent)}
            size={40}
            title={agent.name}
          />
          <span className="card-name" data-testid="card-name">
            {agent.name}
          </span>
          <span className="project-chip">{agent.project}</span>
          {suffix && <span className="instance-badge">{suffix}</span>}
        </div>
        <div className="card-header-right">
          {hasApproval && (
            <span className="status status-approval">
              <span className="status-dot" />
              Approval
            </span>
          )}
          <span className={`status status-${agent.status}`}>
            <span className="status-dot" />
            {statusLabel(agent.status, Boolean(agent.lastResult))}
          </span>
          {/* In the Flow it shows only while you don't talk to it yet, so it
              can start talking but never stop. */}
          {!stopped && !(inFlow && targeted) && (
            <button
              type="button"
              className={`target-toggle${targeted ? ' active' : ''}`}
              aria-pressed={targeted}
              onClick={toggleTarget}
              data-testid="target"
            >
              <MessageIcon size={12} />
              <span>{targeted ? 'Talking' : 'Talk to it'}</span>
            </button>
          )}
        </div>
      </header>

      <h2 className="card-task" data-testid="agent-task">
        {agent.task || agent.project}
      </h2>

      {now && (
        <p className="card-now" data-testid="agent-now" title={now}>
          {now}
        </p>
      )}

      {agent.error ? (
        <p className="card-error" data-testid="agent-error">
          {agent.error}
        </p>
      ) : (
        agent.lastResult &&
        (agent.status === 'idle' || agent.status === 'stopped') && (
          <p className="card-result" data-testid="agent-result">
            {agent.lastResult}
          </p>
        )
      )}

      <div className="card-meta">
        <span
          className={`meta-chip${agent.mode === 'bypass' ? ' meta-chip-danger badge' : ''}`}
          {...(agent.mode === 'bypass'
            ? { 'data-testid': 'bypass-badge' }
            : {})}
        >
          {MODE_NAME[agent.mode]}
        </span>
        {modelMetaLabel && (
          <span className="meta-chip">
            {modelMetaLabel}
            {effectiveEffort ? ` · ${EFFORT_LABEL[effectiveEffort]}` : ''}
          </span>
        )}
      </div>

      {agent.approvals.map((approval) => (
        <div key={approval.id} className="approval" data-testid="approval">
          <div className="approval-head">
            <AlertIcon size={14} className="approval-icon" />
            <p className="approval-title">Wants to {approval.action}</p>
          </div>
          {approval.extras && (
            <p className="extras" data-testid="approval-extras">
              With {approval.extras}
            </p>
          )}
          <pre data-testid="approval-full">{approval.full}</pre>
          <div className="approval-actions">
            <button
              type="button"
              className="btn-allow"
              onClick={() =>
                window.api.answerApproval(agent.id, approval.id, true)
              }
              data-testid="approval-allow"
            >
              Allow
            </button>
            <button
              type="button"
              className="btn-deny"
              onClick={() =>
                window.api.answerApproval(agent.id, approval.id, false)
              }
              data-testid="approval-deny"
            >
              Deny
            </button>
          </div>
        </div>
      ))}

      <footer className="card-footer">
        {stopped && agent.restored ? (
          // From before the app restarted: a message in its chat goes on
          // with the conversation.
          <button
            type="button"
            className="card-footer-btn"
            onClick={() => window.api.setTarget({ project: agent.project })}
            data-testid="open-chat"
          >
            <span>Open chat</span>
          </button>
        ) : stopped ? (
          <button
            type="button"
            className="card-footer-btn"
            onClick={() => window.api.restartAgent(agent.id)}
            data-testid="restart-agent"
          >
            <span>Start again</span>
          </button>
        ) : (
          <button
            type="button"
            className={`card-footer-btn${showControls ? ' active' : ''}`}
            aria-expanded={showControls}
            onClick={() => setShowControls((v) => !v)}
            data-testid="toggle-controls"
          >
            <SlidersIcon size={13} />
            <span>Controls</span>
          </button>
        )}
        <button
          type="button"
          className={`card-footer-btn${showLogs ? ' active' : ''}`}
          aria-expanded={showLogs}
          onClick={() => setShowLogs((v) => !v)}
          data-testid="toggle-logs"
        >
          <TerminalIcon size={13} />
          <span>Logs ({agent.activity.length})</span>
        </button>
      </footer>

      {showControls && !stopped && (
        <div className="card-drawer card-controls-drawer">
          <div className="drawer-grid">
            <div className="mode-control">
              <span>Mode</span>
              <Dropdown
                size="sm"
                label={`${agent.name} mode`}
                value={agent.modeSource === 'agent' ? agent.mode : INHERIT}
                onChange={choose}
                options={[
                  {
                    value: INHERIT,
                    label: `Default (${MODE_NAME[agent.defaultMode]})`,
                  },
                  ...MODES.map((mode) => ({
                    value: mode,
                    label: `${MODE_NAME[mode]}${mode === 'bypass' ? '…' : ''}`,
                  })),
                ]}
                testId="agent-mode"
              />
            </div>
            <div className="mode-control">
              <span>Model</span>
              <Dropdown
                size="sm"
                label={`${agent.name} model`}
                value={modelValue}
                onChange={changeModel}
                options={[
                  {
                    value: INHERIT,
                    label: `Default (${modelDisplayName(models, defaultModel)})`,
                  },
                  ...models.map((model) => ({
                    value: model.id,
                    label: model.name,
                  })),
                ]}
                testId="agent-model"
              />
            </div>
            {efforts.length > 0 && (
              <div className="mode-control">
                <span>Thinking</span>
                <Dropdown
                  size="sm"
                  label={`${agent.name} thinking effort`}
                  value={effortValue}
                  onChange={changeEffort}
                  options={[
                    {
                      value: INHERIT,
                      label: `Default${usableDefaultEffort ? ` (${EFFORT_LABEL[usableDefaultEffort]})` : ''}`,
                    },
                    ...efforts.map((level) => ({
                      value: level,
                      label: EFFORT_LABEL[level],
                    })),
                  ]}
                  testId="agent-effort"
                />
              </div>
            )}
          </div>

          {confirmBypass && (
            <div className="confirm" data-testid="bypass-confirm">
              <p>
                Bypass lets this agent run anything without asking, until you
                change it back.
              </p>
              <div className="confirm-actions">
                <button
                  type="button"
                  className="danger"
                  onClick={() => {
                    setConfirmBypass(false);
                    window.api.setAgentMode(
                      agent.id,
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
                  className="secondary-button"
                  onClick={() => setConfirmBypass(false)}
                  data-testid="bypass-cancel"
                >
                  Cancel
                </button>
              </div>
            </div>
          )}

          {isRunning && (
            <div className="drawer-actions">
              <button
                type="button"
                className="stop-agent-btn"
                onClick={() => window.api.stopAgent(agent.id)}
                data-testid="stop-agent"
              >
                <StopIcon size={12} />
                <span>Stop subagent</span>
              </button>
            </div>
          )}
        </div>
      )}

      {showLogs && (
        <div className="card-drawer card-logs-drawer" data-testid="agent-logs">
          {logs.length === 0 ? (
            <p className="logs-empty">No activity logged yet.</p>
          ) : (
            <ul className="activity">
              {logs.map((entry, i) => (
                <li key={`${entry.time}-${i}`}>
                  <time>{time(entry.time)}</time>
                  <span>
                    {entry.text.length > 300
                      ? `${entry.text.slice(0, 299)}…`
                      : entry.text}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </article>
  );
}
