import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { BrowserState } from '../shared/types';
import { BrowserPanel } from './BrowserPanel';

const PAGE: BrowserState = {
  url: 'https://example.com/a',
  title: 'Example',
  loading: false,
  canGoBack: true,
  canGoForward: false,
};

describe('BrowserPanel', () => {
  it('asks for an address before the first page, with the buttons off', () => {
    const html = renderToStaticMarkup(<BrowserPanel />);
    expect(html).toContain('Type an address or a search');
    expect(html).toMatch(
      /data-testid="browser-back"[^>]*disabled|disabled=""[^>]*data-testid="browser-back"/,
    );
    expect(html).toMatch(/disabled=""[^>]*data-testid="browser-reload"/);
    expect(html).toContain('data-testid="browser-surface"');
    expect(html).toContain('data-testid="browser-url"');
  });

  it('shows the page address, and only the buttons that work', () => {
    const html = renderToStaticMarkup(<BrowserPanel browser={PAGE} />);
    expect(html).toContain('value="https://example.com/a"');
    expect(html).not.toContain('Type an address or a search');
    expect(html).not.toMatch(/disabled=""[^>]*data-testid="browser-back"/);
    expect(html).toMatch(/disabled=""[^>]*data-testid="browser-forward"/);
    expect(html).toContain('aria-label="Reload"');
  });

  it('turns Reload into Stop while a page loads', () => {
    const html = renderToStaticMarkup(
      <BrowserPanel browser={{ ...PAGE, loading: true }} />,
    );
    expect(html).toContain('aria-label="Stop"');
  });
});
