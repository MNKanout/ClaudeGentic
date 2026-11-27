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
// this request, and has stood still long enough. `seenSince` is when the
// window last came into sight or to the front: React keeps drawing while the
// window is minimised or covered, so a line can already be old the moment
// the user first sees it. The wait counts from then at the earliest.
export function allowCounts(
  shown: Shown | undefined,
  id: string,
  now: number,
  seenSince: number,
  wait = SETTLE_MS,
): boolean {
  return (
    !!shown && shown.id === id && now - Math.max(shown.since, seenSince) >= wait
  );
}

// Allow can move, or come into sight, with no React render at all. Calls
// `moved` when a list scrolls, the window or the zoom changes size, or the
// sidebar finishes sliding open. Calls `seen` when the window comes back
// into sight (from minimised, or fully covered) or comes to the front.
// Returns how to stop listening.
export function watchLine(
  win: EventTarget,
  doc: EventTarget & { visibilityState: string },
  moved: () => void,
  seen: () => void,
): () => void {
  // A scroll doesn't bubble up, so catch it on its way down to the list.
  const scroll = { capture: true, passive: true };
  const visibility = () => {
    if (doc.visibilityState === 'visible') seen();
  };
  win.addEventListener('scroll', moved, scroll);
  win.addEventListener('resize', moved);
  win.addEventListener('transitionend', moved);
  // The window's own focus only. Caught on the way down, it would also
  // catch every button in it taking focus.
  win.addEventListener('focus', seen);
  doc.addEventListener('visibilitychange', visibility);
  return () => {
    win.removeEventListener('scroll', moved, scroll);
    win.removeEventListener('resize', moved);
    win.removeEventListener('transitionend', moved);
    win.removeEventListener('focus', seen);
    doc.removeEventListener('visibilitychange', visibility);
  };
}
