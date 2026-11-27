import { describe, expect, it } from 'vitest';
import {
  SETTLE_MS,
  type Shown,
  allowCounts,
  nextShown,
  watchLine,
} from './approvalGuard';

const AT = { x: 120, y: 300 };

describe('the wait before Allow in the sidebar counts', () => {
  it('waits about 600 ms', () => {
    expect(SETTLE_MS).toBe(600);
  });

  it('keeps the time while the same request stays in the same place', () => {
    const first = nextShown(undefined, 'a', AT, 1000);
    expect(first).toEqual({ id: 'a', x: 120, y: 300, since: 1000 });
    expect(nextShown(first, 'a', AT, 1500)).toBe(first);
    // Less than a pixel is not a move.
    expect(nextShown(first, 'a', { x: 120.3, y: 299.8 }, 1500).since).toBe(
      1000,
    );
  });

  it('starts again when the line shows a different request', () => {
    const first = nextShown(undefined, 'a', AT, 1000);
    expect(nextShown(first, 'b', AT, 1500)).toEqual({
      id: 'b',
      x: 120,
      y: 300,
      since: 1500,
    });
  });

  it('starts again when the line moved', () => {
    const first = nextShown(undefined, 'a', AT, 1000);
    expect(nextShown(first, 'a', { x: 120, y: 330 }, 1500).since).toBe(1500);
    expect(nextShown(first, 'a', { x: 90, y: 300 }, 1500).since).toBe(1500);
  });

  it('ignores a click on Allow until the line has stood still for the wait', () => {
    const shown = nextShown(undefined, 'a', AT, 1000);
    expect(allowCounts(shown, 'a', 1000, 0)).toBe(false);
    expect(allowCounts(shown, 'a', 1599, 0)).toBe(false);
    expect(allowCounts(shown, 'a', 1600, 0)).toBe(true);
    expect(allowCounts(shown, 'a', 5000, 0)).toBe(true);
  });

  it('ignores a click on Allow for a request the line is not showing', () => {
    const shown = nextShown(undefined, 'a', AT, 1000);
    expect(allowCounts(shown, 'b', 5000, 0)).toBe(false);
    expect(allowCounts(undefined, 'a', 5000, 0)).toBe(false);
  });

  it('makes an old request wait when it takes the place of one just answered', () => {
    // A double click on Allow: the first answers "a", and "b", waiting for a
    // minute already, now shows where "a" was. The second click is ignored.
    const a = nextShown(undefined, 'a', AT, 1000);
    expect(allowCounts(a, 'a', 3000, 0)).toBe(true);
    const b = nextShown(a, 'b', AT, 3050);
    expect(allowCounts(b, 'b', 3150, 0)).toBe(false);
    expect(allowCounts(b, 'b', 3650, 0)).toBe(true);
  });

  it('makes a line wait when a line above came and pushed it under the pointer', () => {
    const shown = nextShown(undefined, 'a', AT, 1000);
    const pushed = nextShown(shown, 'a', { x: 120, y: 326 }, 4000);
    expect(allowCounts(pushed, 'a', 4100, 0)).toBe(false);
    expect(allowCounts(pushed, 'a', 4600, 0)).toBe(true);
  });

  it('waits again from when the window came back into sight', () => {
    // The request came while the window was minimised or covered: its line
    // is old, but the user only sees it now.
    const shown = nextShown(undefined, 'a', AT, 1000);
    expect(allowCounts(shown, 'a', 9000, 0)).toBe(true);
    expect(allowCounts(shown, 'a', 9000, 8500)).toBe(false);
    expect(allowCounts(shown, 'a', 9099, 8500)).toBe(false);
    expect(allowCounts(shown, 'a', 9100, 8500)).toBe(true);
    // A line newer than that still waits its own time.
    const fresh = nextShown(undefined, 'b', AT, 9000);
    expect(allowCounts(fresh, 'b', 9100, 8500)).toBe(false);
    expect(allowCounts(fresh, 'b', 9600, 8500)).toBe(true);
  });
});

describe('watching a sidebar line between renders', () => {
  const watched = () => {
    const win = new EventTarget();
    const doc = Object.assign(new EventTarget(), { visibilityState: 'hidden' });
    const calls = { moved: 0, seen: 0 };
    const stop = watchLine(
      win,
      doc,
      () => calls.moved++,
      () => calls.seen++,
    );
    return { win, doc, calls, stop };
  };

  it('restarts the wait when Allow moved with no render', () => {
    // A line that has waited a while; then the list scrolls and carries it
    // under the pointer, and no state push comes to render it again.
    const win = new EventTarget();
    const doc = Object.assign(new EventTarget(), {
      visibilityState: 'visible',
    });
    let place = AT;
    let now = 1000;
    let shown: Shown | undefined = nextShown(undefined, 'a', place, now);
    const measure = () => {
      shown = nextShown(shown, 'a', place, now);
    };
    const stop = watchLine(win, doc, measure, () => {});
    now = 5000;
    place = { x: 120, y: 260 };
    win.dispatchEvent(new Event('scroll'));
    expect(allowCounts(shown, 'a', 5100, 0)).toBe(false);
    expect(allowCounts(shown, 'a', 5600, 0)).toBe(true);
    stop();
  });

  it('reports a scroll, a resize and the end of a slide as a move', () => {
    const { win, calls } = watched();
    win.dispatchEvent(new Event('scroll'));
    win.dispatchEvent(new Event('resize'));
    win.dispatchEvent(new Event('transitionend'));
    expect(calls).toEqual({ moved: 3, seen: 0 });
  });

  it('reports the window coming into sight, or to the front', () => {
    const { win, doc, calls } = watched();
    // Going out of sight is not coming back.
    doc.dispatchEvent(new Event('visibilitychange'));
    expect(calls.seen).toBe(0);
    doc.visibilityState = 'visible';
    doc.dispatchEvent(new Event('visibilitychange'));
    expect(calls.seen).toBe(1);
    win.dispatchEvent(new Event('focus'));
    expect(calls).toEqual({ moved: 0, seen: 2 });
  });

  it('stops listening once the line is gone', () => {
    const { win, doc, calls, stop } = watched();
    stop();
    doc.visibilityState = 'visible';
    for (const name of ['scroll', 'resize', 'transitionend', 'focus'])
      win.dispatchEvent(new Event(name));
    doc.dispatchEvent(new Event('visibilitychange'));
    expect(calls).toEqual({ moved: 0, seen: 0 });
  });
});
