import type { ReactNode } from 'react';
import type { ApprovalView } from '../shared/types';

// A waiting request in two short lines: what it is and what it's for (the
// agent's own words, as a quote), then what it may touch, worked out by the
// app from the call. The exact call is one click away, folded. Its other
// fields (like run_in_background) stay in sight, never folded. Allow and
// Deny sit with the caller: they answer this request by its id, whatever
// the agent's words say.
export function ApprovalSummary({
  approval,
  icon,
}: {
  approval: ApprovalView;
  icon?: ReactNode;
}) {
  const effects = approval.effects ?? [];
  const kind = approval.kind ?? `Wants to ${approval.action}`;
  // Kept to one line; the whole of it shows on hover.
  return (
    <>
      <div className="approval-head">
        {icon}
        <p
          className="approval-title"
          title={approval.purpose ? `${kind} · “${approval.purpose}”` : kind}
          data-testid="approval-title"
        >
          {kind}
          {approval.purpose && (
            <>
              {' · '}
              <q
                className="approval-purpose"
                title={`In the agent's own words: ${approval.purpose}`}
                data-testid="approval-purpose"
              >
                {approval.purpose}
              </q>
            </>
          )}
        </p>
      </div>
      {effects.length > 0 && (
        <ul className="approval-effects" data-testid="approval-effects">
          {effects.map((effect) => (
            <li key={effect} className="approval-effect">
              {effect}
            </li>
          ))}
        </ul>
      )}
      {approval.extras && (
        <p className="extras" data-testid="approval-extras">
          With {approval.extras}
        </p>
      )}
      <details className="approval-call">
        <summary>Show the exact call</summary>
        <pre data-testid="approval-full">{approval.full}</pre>
      </details>
    </>
  );
}
