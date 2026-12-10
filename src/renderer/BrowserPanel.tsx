import { useEffect, useRef, useState } from 'react';
import type { BrowserState } from '../shared/types';
import {
  ArrowLeftIcon,
  ArrowRightIcon,
  GlobeIcon,
  RefreshIcon,
  XIcon,
} from './icons';

// The Browser view: a toolbar, and an empty box where the native web page
// is drawn (a native view is not part of this page, so the box reports
// where it is and main places the view over it). Mounted only while the box
// is on screen: leaving the view, or opening Settings or Plugins, hides the
// native view, which would otherwise be drawn over them.
export function BrowserPanel({ browser }: { browser?: BrowserState }) {
  const surface = useRef<HTMLDivElement>(null);
  const address = useRef<HTMLInputElement>(null);
  // What the user is typing in the address bar; undefined: show the page's.
  const [draft, setDraft] = useState<string>();

  useEffect(() => {
    const box = surface.current;
    if (!box) return;
    const report = () => {
      const { x, y, width, height } = box.getBoundingClientRect();
      window.api.browserBounds({ x, y, width, height });
    };
    report();
    window.api.browserShow(true);
    const observer = new ResizeObserver(report);
    observer.observe(box);
    window.addEventListener('resize', report);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', report);
      window.api.browserShow(false);
    };
  }, []);

  const loading = browser?.loading === true;
  return (
    <div className="browser-panel" data-testid="browser-panel">
      <form
        className="browser-bar"
        onSubmit={(event) => {
          event.preventDefault();
          if (draft?.trim()) window.api.browserNavigate(draft);
          setDraft(undefined);
          address.current?.blur();
        }}
      >
        <button
          type="button"
          className="browser-btn"
          onClick={() => window.api.browserBack()}
          disabled={!browser?.canGoBack}
          aria-label="Back"
          title="Back"
          data-testid="browser-back"
        >
          <ArrowLeftIcon size={16} />
        </button>
        <button
          type="button"
          className="browser-btn"
          onClick={() => window.api.browserForward()}
          disabled={!browser?.canGoForward}
          aria-label="Forward"
          title="Forward"
          data-testid="browser-forward"
        >
          <ArrowRightIcon size={16} />
        </button>
        <button
          type="button"
          className="browser-btn"
          onClick={() => window.api.browserReload()}
          disabled={!browser}
          aria-label={loading ? 'Stop' : 'Reload'}
          title={loading ? 'Stop' : 'Reload'}
          data-testid="browser-reload"
        >
          {loading ? <XIcon size={16} /> : <RefreshIcon size={16} />}
        </button>
        <input
          ref={address}
          type="text"
          className="browser-url"
          value={draft ?? browser?.url ?? ''}
          onChange={(event) => setDraft(event.target.value)}
          onFocus={(event) => event.target.select()}
          onBlur={() => setDraft(undefined)}
          placeholder="Search or enter an address"
          aria-label="Address"
          spellCheck={false}
          autoCapitalize="off"
          autoCorrect="off"
          maxLength={2048}
          data-testid="browser-url"
        />
      </form>
      <div
        className="browser-surface"
        ref={surface}
        data-testid="browser-surface"
      >
        {!browser && (
          <div className="browser-empty">
            <span className="empty-state-icon" aria-hidden="true">
              <GlobeIcon size={20} />
            </span>
            <h2>Type an address or a search</h2>
            <p>
              Browse, click and log in here. Your logins are kept for next time.
            </p>
          </div>
        )}
      </div>
    </div>
  );
}
