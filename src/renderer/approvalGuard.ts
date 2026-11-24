// Allow and Deny right in the sidebar. Requests come and go while the
// pointer rests there, so a click meant for something else could land on an
// Allow button that has just appeared, or that just slid under the pointer
// when a line above came or went. Such a click is ignored: a click on Allow
// counts only once its line has shown the same request, in the same place,
// for a moment. Deny is always safe, so it needs no wait.

export const SETTLE_MS = 600;

// The request a line shows, where its Allow button is, and since when it has
// shown that request there.
export type Shown = { id: string; x: number; y: number; since: number };

// The line as it is now. The same request in the same place keeps its time;
// a different request, or a move, starts the wait again.
export function nextShown(
  previous: Shown | undefined,
  id: string,
  place: { x: number; y: number },
  now: number,
): Shown {
  // Whole pixels, so a rounding wobble doesn't count as a move.
  const x = Math.round(place.x);
  const y = Math.round(place.y);
  if (previous && previous.id === id && previous.x === x && previous.y === y)
    return previous;
  return { id, x, y, since: now };
}

// Whether a click on Allow for this request counts: its line shows exactly
// this request, and has stood still long enough.
export function allowCounts(
  shown: Shown | undefined,
  id: string,
  now: number,
  wait = SETTLE_MS,
): boolean {
  return !!shown && shown.id === id && now - shown.since >= wait;
}
