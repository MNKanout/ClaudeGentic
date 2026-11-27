import type { WebContents } from 'electron';

// Keeps the app window from staying blank. Now and then the page doesn't
// draw at startup (a first load that fails or is cut short while the dev
// server is still getting ready) and nothing loads it again, leaving a dark,
// empty window. This reloads it when it failed to load, drew nothing a few
// seconds after loading, or its page process went away; a few times at
// most, and says why in the app's output.

export type WatchedContents = Pick<
  WebContents,
  'on' | 'executeJavaScript' | 'reload' | 'isDestroyed'
>;

// Chromium's "a newer load replaced this one": not a failure.
const ERR_ABORTED = -3;

export function watchWindowDraws(
  contents: WatchedContents,
  {
    log = (text: string) => console.log(`[window] ${text}`),
    checkAfterMs = 6000,
    maxReloads = 3,
  }: {
    log?: (text: string) => void;
    checkAfterMs?: number;
    maxReloads?: number;
  } = {},
): void {
  let reloads = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const reload = (why: string) => {
    if (contents.isDestroyed()) return;
    if (reloads >= maxReloads) {
      log(
        `The window ${why}; it has been reloaded ${maxReloads} times, so not again.`,
      );
      return;
    }
    reloads++;
    log(`The window ${why}; reloading it (${reloads} of ${maxReloads}).`);
    contents.reload();
  };

  contents.on(
    'did-fail-load',
    (_event, code, description, _url, isMainFrame) => {
      if (!isMainFrame || code === ERR_ABORTED) return;
      clearTimeout(timer);
      timer = setTimeout(() => reload(`failed to load (${description})`), 1000);
    },
  );

  contents.on('did-finish-load', () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      if (contents.isDestroyed()) return;
      contents
        .executeJavaScript(
          "(document.getElementById('root')?.childElementCount ?? 0) > 0",
        )
        .catch(() => false)
        .then((drawn) => {
          if (drawn === true) reloads = 0;
          else reload('drew nothing');
        });
    }, checkAfterMs);
  });

  contents.on('render-process-gone', (_event, details) => {
    if (details.reason !== 'clean-exit')
      reload(`page process went away (${details.reason})`);
  });
}
