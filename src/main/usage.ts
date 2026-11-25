import { EventEmitter } from 'node:events';
import type { PlanUsage, UsageWindow } from '../shared/types';

// What the usage meters show: how full a session's context is, and how
// much of the plan's 5-hour and weekly limits is used. Both come from the
// SDK's own reports on a running session (what Claude Code's /context and
// /usage show); the app calls nothing else for them.

type Window = { utilization: number | null; resets_at: string | null } | null;

export type UsageSession = {
  getContextUsage?(opts?: {
    detail?: 'summary' | 'full';
  }): Promise<{ percentage: number }>;
  usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET?(opts?: {
    skipBehaviors?: boolean;
  }): Promise<{
    rate_limits_available: boolean;
    rate_limits: { five_hour?: Window; seven_day?: Window } | null;
  }>;
};

const percent = (value: number) =>
  Math.round(Math.min(100, Math.max(0, value)));

// How full a session's context is, 0 to 100 (undefined: it can't say).
export async function contextPercent(
  session: UsageSession,
): Promise<number | undefined> {
  if (!session.getContextUsage) return undefined;
  try {
    const usage = await session.getContextUsage({ detail: 'summary' });
    return Number.isFinite(usage?.percentage)
      ? percent(usage.percentage)
      : undefined;
  } catch {
    return undefined;
  }
}

export function toWindow(window: Window | undefined): UsageWindow | undefined {
  if (!window || typeof window.utilization !== 'number') return undefined;
  if (!Number.isFinite(window.utilization)) return undefined;
  const resets = window.resets_at ? Date.parse(window.resets_at) : NaN;
  return {
    percent: percent(window.utilization),
    ...(Number.isFinite(resets) ? { resetsAt: resets } : {}),
  };
}

// The plan's limits, asked of whichever session just ended a turn, at most
// once a minute (a forced ask, when the SDK says they changed, too). Emits
// 'change' with a new reading.
export class PlanLimits extends EventEmitter {
  private usage: PlanUsage = {};
  private last = -Infinity;
  private asking = false;

  constructor(
    private minGapMs = 60_000,
    private clock: () => number = Date.now,
  ) {
    super();
  }

  current(): PlanUsage {
    return this.usage;
  }

  refresh(session: UsageSession, force = false): Promise<void> {
    const ask =
      session.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET;
    if (!ask || this.asking) return Promise.resolve();
    if (!force && this.clock() - this.last < this.minGapMs)
      return Promise.resolve();
    this.asking = true;
    this.last = this.clock();
    return ask
      .call(session, { skipBehaviors: true })
      .then((answer) => {
        // An API key or a plan without limits: nothing to show.
        if (!answer?.rate_limits_available || !answer.rate_limits) return;
        const fiveHour = toWindow(answer.rate_limits.five_hour);
        const weekly = toWindow(answer.rate_limits.seven_day);
        this.usage = {
          ...(fiveHour ? { fiveHour } : {}),
          ...(weekly ? { weekly } : {}),
        };
        this.emit('change');
      })
      .catch(() => {
        // Keep the last reading; the next turn asks again.
      })
      .finally(() => {
        this.asking = false;
      });
  }
}
