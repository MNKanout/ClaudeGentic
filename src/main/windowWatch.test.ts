import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type WatchedContents, watchWindowDraws } from './windowWatch';

class FakeContents extends EventEmitter {
  drawn = false;
  reloads = 0;
  destroyed = false;
  executeJavaScript = vi.fn(async () => this.drawn);
  reload() {
    this.reloads++;
  }
  isDestroyed() {
    return this.destroyed;
  }
}

function setup() {
  const contents = new FakeContents();
  const logs: string[] = [];
  watchWindowDraws(contents as unknown as WatchedContents, {
    log: (text) => logs.push(text),
  });
  return { contents, logs };
}

describe('the window watch', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('leaves a window that drew alone', async () => {
    const { contents, logs } = setup();
    contents.drawn = true;
    contents.emit('did-finish-load');
    await vi.advanceTimersByTimeAsync(7000);
    expect(contents.reloads).toBe(0);
    expect(logs).toEqual([]);
  });

  it('reloads a window that drew nothing a few seconds after loading, and says why', async () => {
    const { contents, logs } = setup();
    contents.emit('did-finish-load');
    await vi.advanceTimersByTimeAsync(5000);
    expect(contents.reloads).toBe(0); // not before it had time to draw
    await vi.advanceTimersByTimeAsync(2000);
    expect(contents.reloads).toBe(1);
    expect(logs).toEqual(['The window drew nothing; reloading it (1 of 3).']);
  });

  it('reloads after a failed load, but not after one a newer load replaced', async () => {
    const { contents } = setup();
    contents.emit('did-fail-load', {}, -3, 'ERR_ABORTED', 'http://x', true);
    contents.emit(
      'did-fail-load',
      {},
      -102,
      'ERR_CONNECTION_REFUSED',
      'http://x',
      false,
    );
    await vi.advanceTimersByTimeAsync(2000);
    expect(contents.reloads).toBe(0);
    contents.emit(
      'did-fail-load',
      {},
      -102,
      'ERR_CONNECTION_REFUSED',
      'http://x',
      true,
    );
    await vi.advanceTimersByTimeAsync(1500);
    expect(contents.reloads).toBe(1);
  });

  it('gives up after three reloads in a row, and starts counting again once it draws', async () => {
    const { contents, logs } = setup();
    for (let i = 0; i < 4; i++) {
      contents.emit('did-finish-load');
      await vi.advanceTimersByTimeAsync(7000);
    }
    expect(contents.reloads).toBe(3);
    expect(logs.at(-1)).toContain('not again');
    contents.drawn = true;
    contents.emit('did-finish-load');
    await vi.advanceTimersByTimeAsync(7000);
    contents.drawn = false;
    contents.emit('did-finish-load');
    await vi.advanceTimersByTimeAsync(7000);
    expect(contents.reloads).toBe(4);
  });

  it('reloads when the page process goes away, but not when the app closes it', () => {
    const { contents } = setup();
    contents.emit('render-process-gone', {}, { reason: 'clean-exit' });
    expect(contents.reloads).toBe(0);
    contents.emit('render-process-gone', {}, { reason: 'crashed' });
    expect(contents.reloads).toBe(1);
    contents.destroyed = true;
    contents.emit('render-process-gone', {}, { reason: 'crashed' });
    expect(contents.reloads).toBe(1);
  });
});
