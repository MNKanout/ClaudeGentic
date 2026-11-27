import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';
import { PanelResizer, usePanelWidth } from './PanelResizer';

function Width({ storageKey }: { storageKey: string }) {
  const [width] = usePanelWidth(storageKey, 'chat');
  return <span>{width ?? 'default'}</span>;
}

afterEach(() => {
  delete (globalThis as { localStorage?: unknown }).localStorage;
});

describe('the lines between the panels', () => {
  it('is a focusable vertical separator with its width and limits', () => {
    const html = renderToStaticMarkup(
      <PanelResizer
        panel="sidebar"
        label="Resize the sidebar"
        width={236}
        max={420}
        onResize={() => {}}
        onReset={() => {}}
      />,
    );
    expect(html).toContain('role="separator"');
    expect(html).toContain('aria-orientation="vertical"');
    expect(html).toContain('aria-label="Resize the sidebar"');
    expect(html).toContain('aria-valuenow="236"');
    expect(html).toContain('aria-valuemin="200"');
    expect(html).toContain('aria-valuemax="420"');
    expect(html).toContain('tabindex="0"');
    expect(html).toContain('class="panel-resizer panel-resizer--sidebar"');
  });

  it('never offers a maximum under the panel’s minimum', () => {
    const html = renderToStaticMarkup(
      <PanelResizer
        panel="chat"
        label="Resize the chat"
        width={300}
        max={120}
        onResize={() => {}}
        onReset={() => {}}
      />,
    );
    expect(html).toContain('aria-valuemin="300"');
    expect(html).toContain('aria-valuemax="300"');
  });

  it('remembers a dragged width, and works without storage', () => {
    (globalThis as { localStorage?: unknown }).localStorage = {
      getItem: (key: string) => (key === 'vo-width-chat' ? '500' : null),
      setItem: () => {},
    };
    expect(renderToStaticMarkup(<Width storageKey="vo-width-chat" />)).toBe(
      '<span>500</span>',
    );
    (globalThis as { localStorage?: unknown }).localStorage = {
      getItem: () => {
        throw new Error('blocked');
      },
    };
    expect(renderToStaticMarkup(<Width storageKey="vo-width-chat" />)).toBe(
      '<span>default</span>',
    );
  });
});
