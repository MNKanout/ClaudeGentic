import { ApprovalSummary } from './ApprovalSummary';
import { Avatar, avatarState } from './Avatar';
import { Dropdown } from './Dropdown';
import { useState } from 'react';
import {
  EFFORT_LABEL,
  findModelOption,
  modelDisplayName,
  modelLabel,
  supportedEffortsFor,
  withCurrentModel,
} from '../shared/models';
import type {
  AgentStatus,
  AgentView,
  EffortLevel,
  HelperView,
  Mode,
  ModelOption,
} from '../shared/types';
import { MINI_BOSS } from '../shared/agentLook';
import { moreLabel, shownHelpers, workingOn } from './helperList';
import {
  localLabel,
  localOptions,
  localValue,
  pickLocal,
  useLocalModels,
} from './localModels';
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

const HELPER_STATUS: Record<HelperView['status'], string> = {
  working: 'Working',
  done: 'Done',
  failed: 'Failed',
  stopped: 'Stopped',
};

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
  // The card sits beside the Flow. There its Talk to it button only starts
  // talking to its agent, never stops (that would send the chat Home).
  inFlow?: boolean;
}) {
  // Bypass waiting for the confirm step: chosen, or as the default the card
  // would go back to (a project set to Bypass in the config file).
  const [confirmBypass, setConfirmBypass] = useState<
    false | 'bypass' | 'default'
  >(false);
  const [showControls, setShowControls] = useState(defaultShowControls);
  const [showLogs, setShowLogs] = useState(defaultShowLogs);
  // Its other (and finished) helpers, folded under the latest.
  const [showHelpers, setShowHelpers] = useState(false);
  const helpers = shownHelpers(agent, showHelpers);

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

  // Only its Talk to it button talks to this agent (another press stops):
  // a click anywhere else on the card, to answer an approval or look at its
  // settings, must never move the chat.
  const toggleTarget = () =>
    window.api.setTarget(targeted ? undefined : { agent: agent.id });

  const modeValue = agent.modeSource === 'agent' ? agent.mode : INHERIT;
  const choose = (value: string) => {
    // The current choice picked again sends it again (Claude Code may have
    // turned it off), but never Bypass: that only a new start brings back.
    if (value === modeValue && agent.mode === 'bypass') return;
    if (value === 'bypass') return setConfirmBypass('bypass');
    if (value === INHERIT && agent.defaultMode === 'bypass')
      return setConfirmBypass('default');
    setConfirmBypass(false);
    window.api.setAgentMode(
      agent.id,
      value === INHERIT ? undefined : (value as Mode),
    );
  };

  // A local agent's model is LM Studio's, listed apart from Claude's.
  const models = withCurrentModel(
    availableModels,
    agent.local ? undefined : agent.model,
  );
  const localModels = useLocalModels(showControls && !stopped);
  const resolvedAgentModel = agent.model
    ? (findModelOption(models, agent.model)?.id ?? agent.model)
    : undefined;
  const resolvedDefaultModel = defaultModel
    ? (findModelOption(models, defaultModel)?.id ?? defaultModel)
    : undefined;
  const modelValue = agent.local
    ? localValue(agent.local)
    : resolvedAgentModel === resolvedDefaultModel
      ? INHERIT
      : (resolvedAgentModel ?? INHERIT);
  // A local model takes no effort (Thinking is hidden).
  const efforts = agent.local
    ? []
    : supportedEffortsFor(models, resolvedAgentModel);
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

  // Its own model, else the default, else the one its session runs on.
  const effectiveModelId =
    resolvedAgentModel ?? resolvedDefaultModel ?? agent.activeModel;
  const effectiveEffort =
    efforts.length > 0 ? (safeAgentEffort ?? usableDefaultEffort) : undefined;
  const modelMetaLabel = agent.local
    ? localLabel(agent.local)
    : effectiveModelId
      ? modelDisplayName(models, effectiveModelId)
      : undefined;

  const changeModel = (value: string) => {
    if (pickLocal(agent, value, INHERIT)) return;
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
  const now = workingOn(agent);

  return (
    <article
      className={`card${targeted ? ' targeted' : ''}${
        hasApproval ? ' needs-approval' : ''
      }${stopped ? ' stopped' : ''}`}
      data-testid={`card-${agent.id}`}
      title={
        stopped && agent.restored
          ? 'Kept from before the app restarted. Write to its chat to go on.'
          : stopped
            ? 'This agent has stopped. Start it again to give it more work.'
            : undefined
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
            <span className="agent-role"> · {MINI_BOSS}</span>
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

      {(agent.helpers?.length ?? 0) > 0 && (
        <div className="card-helpers" data-testid="card-helpers">
          {helpers.shown.map((helper) => (
            <p
              key={helper.id}
              className={`card-helper card-helper--${helper.status}`}
              title={helper.summary ?? helper.description}
            >
              <span className="card-helper-dot" aria-hidden="true" />
              <span className="card-helper-text">{helper.description}</span>
              <span className="card-helper-status">
                {helper.status === 'working'
                  ? (helper.lastTool ?? 'Working')
                  : HELPER_STATUS[helper.status]}
              </span>
            </p>
          ))}
          {(helpers.more > 0 || (showHelpers && helpers.shown.length > 1)) && (
            <button
              type="button"
              className="card-helpers-toggle"
              onClick={() => setShowHelpers((v) => !v)}
              aria-expanded={showHelpers}
              data-testid="toggle-helpers"
            >
              {showHelpers
                ? 'Show less'
                : helpers.shown.length === 0
                  ? `${helpers.more} finished helper${helpers.more === 1 ? '' : 's'}`
                  : moreLabel(helpers.more, helpers.finished)}
            </button>
          )}
        </div>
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
          <ApprovalSummary
            approval={approval}
            icon={<AlertIcon size={14} className="approval-icon" />}
          />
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
                value={modeValue}
                onChange={choose}
                allowSame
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
                    label: modelLabel(model, agent.mode),
                  })),
                  ...localOptions(localModels, agent.local),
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
                <span>Stop mini boss</span>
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
