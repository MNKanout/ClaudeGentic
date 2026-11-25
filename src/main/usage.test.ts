import { describe, expect, it } from 'vitest';
import { PlanLimits, contextPercent, toWindow } from './usage';

const answer = (fiveHour: number | null, weekly: number | null) => ({
  rate_limits_available: true,
  rate_limits: {
    five_hour: { utilization: fiveHour, resets_at: '2026-11-25T14:00:00Z' },
    seven_day: { utilization: weekly, resets_at: null },
  },
});

describe('usage', () => {
  it('reads how full a context is, and nothing when it can’t say', async () => {
    expect(
      await contextPercent({
        getContextUsage: async () => ({ percentage: 41.6 }),
      }),
    ).toBe(42);
    expect(await contextPercent({})).toBeUndefined();
    expect(
      await contextPercent({
        getContextUsage: async () => {
          throw new Error('old CLI');
        },
      }),
    ).toBeUndefined();
  });

  it('turns a limit window into a meter reading', () => {
    expect(toWindow({ utilization: 12.4, resets_at: null })).toEqual({
      percent: 12,
    });
    expect(
      toWindow({ utilization: 130, resets_at: '2026-11-25T14:00:00Z' }),
    ).toEqual({ percent: 100, resetsAt: Date.parse('2026-11-25T14:00:00Z') });
    expect(toWindow({ utilization: null, resets_at: null })).toBeUndefined();
    expect(toWindow(null)).toBeUndefined();
  });

  it('asks for the plan’s limits at most once a minute, unless told they changed', async () => {
    let now = 0;
    let asked = 0;
    const limits = new PlanLimits(60_000, () => now);
    const session = {
      usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: async () => {
        asked++;
        return answer(20, 55);
      },
    };
    let changes = 0;
    limits.on('change', () => changes++);
    await limits.refresh(session);
    expect(limits.current()).toEqual({
      fiveHour: { percent: 20, resetsAt: Date.parse('2026-11-25T14:00:00Z') },
      weekly: { percent: 55 },
    });
    now = 30_000;
    await limits.refresh(session);
    expect(asked).toBe(1);
    await limits.refresh(session, true);
    expect(asked).toBe(2);
    now = 200_000;
    await limits.refresh(session);
    expect(asked).toBe(3);
    expect(changes).toBe(3);
  });

  it('shows nothing without plan limits (an API key), and keeps a reading on failure', async () => {
    const limits = new PlanLimits(0);
    await limits.refresh({
      usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: async () => ({
        rate_limits_available: false,
        rate_limits: null,
      }),
    });
    expect(limits.current()).toEqual({});
    await limits.refresh({
      usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: async () =>
        answer(10, 10),
    });
    await limits.refresh({
      usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: async () => {
        throw new Error('offline');
      },
    });
    expect(limits.current().fiveHour?.percent).toBe(10);
    // A session without the call is fine.
    await limits.refresh({});
  });
});
