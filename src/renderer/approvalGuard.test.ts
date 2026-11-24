import { describe, expect, it } from 'vitest';
import { SETTLE_MS, allowCounts, nextShown } from './approvalGuard';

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
    expect(allowCounts(shown, 'a', 1000)).toBe(false);
    expect(allowCounts(shown, 'a', 1599)).toBe(false);
    expect(allowCounts(shown, 'a', 1600)).toBe(true);
    expect(allowCounts(shown, 'a', 5000)).toBe(true);
  });

  it('ignores a click on Allow for a request the line is not showing', () => {
    const shown = nextShown(undefined, 'a', AT, 1000);
    expect(allowCounts(shown, 'b', 5000)).toBe(false);
    expect(allowCounts(undefined, 'a', 5000)).toBe(false);
  });

  it('makes an old request wait when it takes the place of one just answered', () => {
    // A double click on Allow: the first answers "a", and "b", waiting for a
    // minute already, now shows where "a" was. The second click is ignored.
    const a = nextShown(undefined, 'a', AT, 1000);
    expect(allowCounts(a, 'a', 3000)).toBe(true);
    const b = nextShown(a, 'b', AT, 3050);
    expect(allowCounts(b, 'b', 3150)).toBe(false);
    expect(allowCounts(b, 'b', 3650)).toBe(true);
  });

  it('makes a line wait when a line above came and pushed it under the pointer', () => {
    const shown = nextShown(undefined, 'a', AT, 1000);
    const pushed = nextShown(shown, 'a', { x: 120, y: 326 }, 4000);
    expect(allowCounts(pushed, 'a', 4100)).toBe(false);
    expect(allowCounts(pushed, 'a', 4600)).toBe(true);
  });
});
