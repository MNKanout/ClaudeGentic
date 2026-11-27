import type { AgentView, HelperView } from '../shared/types';

// A lead's helpers, and what it is doing, as the Flow and the cards show
// them.

// How long a hand-off or a report keeps its link moving.
export const PULSE_MS = 6000;

const recent = (time: number | undefined, now: number) =>
  time !== undefined && now - time < PULSE_MS;

// The helpers shown under a lead. Folded (as it starts): only its latest
// working helper, or one that just ended while its link still moves up.
// The rest wait behind "+N more", and a finished helper is archived there:
// out of sight, never gone. Unfolded: all of them, working ones first.
export function shownHelpers(
  agent: AgentView,
  unfolded = false,
  now = Date.now(),
): { shown: HelperView[]; more: number; finished: number } {
  const all = agent.helpers ?? [];
  const sorted = [
    ...all.filter((h) => h.status === 'working').reverse(),
    ...all.filter((h) => h.status !== 'working').reverse(),
  ];
  const finished =
    all.length - all.filter((h) => h.status === 'working').length;
  if (unfolded) return { shown: sorted, more: 0, finished };
  const first = sorted[0];
  const shown =
    first && (first.status === 'working' || recent(first.endedAt, now))
      ? [first]
      : [];
  return { shown, more: sorted.length - shown.length, finished };
}

// What a lead is doing right now, while it runs: its latest tool call or
// words. The card's "now" line and its banner in the Flow.
export function workingOn(agent: AgentView): string | undefined {
  if (agent.status !== 'working' && agent.status !== 'starting')
    return undefined;
  return agent.activity
    .filter((e) => e.kind === 'tool' || e.kind === 'agent')
    .at(-1)?.text;
}

// "+3 more (2 finished)": what the folded toggle hides.
export function moreLabel(more: number, finished: number): string {
  const done = Math.min(more, finished);
  return done > 0 ? `+${more} more (${done} finished)` : `+${more} more`;
}
