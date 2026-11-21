import { useState } from 'react';
import type { AgentView, Mode } from '../shared/types';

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
}: {
  agent: AgentView;
  // The user is talking to this agent.
  targeted: boolean;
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
