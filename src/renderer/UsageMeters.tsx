import type { PlanUsage, UsageWindow } from '../shared/types';

// Three thin meters under Settings, always in sight: how full the context
// of whom the chat talks to is, and how much of the plan's 5-hour and
// weekly limits is used. A dash until a turn has reported them.

// From here a meter warns (its fill turns amber), then alarms (red).
const WARN = 75;
const ALARM = 90;

export function meterTone(percent: number | undefined): string {
  if (percent === undefined) return 'none';
  return percent >= ALARM ? 'alarm' : percent >= WARN ? 'warn' : 'ok';
}

// "Resets 14:20" today, "Resets Mon 09:00" another day.
export function resetLabel(resetsAt: number | undefined, now = Date.now()) {
  if (resetsAt === undefined) return undefined;
  const at = new Date(resetsAt);
  const time = at.toLocaleTimeString([], {
    hour: '2-digit',
    minute: '2-digit',
  });
  const sameDay = new Date(now).toDateString() === at.toDateString();
  return sameDay
    ? `Resets ${time}`
    : `Resets ${at.toLocaleDateString([], { weekday: 'short' })} ${time}`;
}

function Meter({
  id,
  label,
  percent,
  hint,
}: {
  id: string;
  label: string;
  percent?: number;
  hint: string;
}) {
  return (
    <div
      className={`usage-meter usage-meter--${meterTone(percent)}`}
      title={hint}
      data-testid={`usage-${id}`}
    >
      <span className="usage-label">{label}</span>
      <span
        className="usage-track"
        role="meter"
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={100}
        {...(percent !== undefined ? { 'aria-valuenow': percent } : {})}
      >
        <span className="usage-fill" style={{ width: `${percent ?? 0}%` }} />
      </span>
      <span className="usage-value">
        {percent === undefined ? '—' : `${percent}%`}
      </span>
    </div>
  );
}

const windowHint = (name: string, window: UsageWindow | undefined) =>
  window
    ? `${name}: ${window.percent}% used.${window.resetsAt !== undefined ? ` ${resetLabel(window.resetsAt)}.` : ''}`
    : `${name}: not reported yet. It shows after a turn, on a Claude plan.`;

export function UsageMeters({
  context,
  contextOf,
  plan,
}: {
  // How full the context of whom the chat talks to is.
  context?: number;
  // Whose context that is ("the main boss", an agent's name).
  contextOf: string;
  plan?: PlanUsage;
}) {
  return (
    <div className="usage-meters" data-testid="usage-meters">
      <Meter
        id="context"
        label="Context"
        percent={context}
        hint={
          context === undefined
            ? `Context of ${contextOf}: not reported yet. It shows after a turn.`
            : `Context of ${contextOf}: ${context}% full.`
        }
      />
      <Meter
        id="five-hour"
        label="5-hour"
        percent={plan?.fiveHour?.percent}
        hint={windowHint('5-hour limit', plan?.fiveHour)}
      />
      <Meter
        id="weekly"
        label="Weekly"
        percent={plan?.weekly?.percent}
        hint={windowHint('Weekly limit', plan?.weekly)}
      />
    </div>
  );
}
