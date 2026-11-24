import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';
import { CLAUDE_FALLBACK_MODELS } from '../shared/models';
import type { PluginInventory } from '../shared/types';
import { PluginsPanel } from './PluginsView';
import { Sidebar } from './Sidebar';
import { Transcript } from './Transcript';

const INVENTORY: PluginInventory = { plugins: [], servers: [], builtIn: [] };

// A window's storage holding the given remembered choices.
function remember(values: Record<string, string>) {
  (globalThis as { localStorage?: unknown }).localStorage = {
    getItem: (key: string) => values[key] ?? null,
    setItem: () => {},
  };
}

afterEach(() => {
  delete (globalThis as { localStorage?: unknown }).localStorage;
});

describe('folding panels away', () => {
  it('keeps a folded sidebar or chat in place, but inert (out of sight and the tab order)', () => {
    const sidebar = (collapsed: boolean) =>
      renderToStaticMarkup(
        <Sidebar
          auth={{ status: 'signed-in' }}
          projects={[]}
          agents={[]}
          onTarget={() => {}}
          showSettings={false}
          onToggleSettings={() => {}}
          collapsed={collapsed}
        />,
      );
    expect(sidebar(true)).toMatch(
      /<aside class="sidebar" aria-label="Projects" inert="">/,
    );
    expect(sidebar(false)).not.toContain('inert');
    const chat = renderToStaticMarkup(
      <Transcript
        folded
        entries={[]}
        busy={false}
        availableModels={CLAUDE_FALLBACK_MODELS}
        onSend={() => {}}
      />,
    );
    expect(chat).toMatch(
      /<section class="transcript" aria-label="Conversation" inert="">/,
    );
  });

  it('shows the plugin list with a button to fold it, by default', () => {
    const html = renderToStaticMarkup(<PluginsPanel inventory={INVENTORY} />);
    expect(html).toContain('data-testid="fold-plugin-list"');
    expect(html).not.toContain('plugins--list-folded');
  });

  it('remembers a folded plugin list: a thin strip with a button to bring it back', () => {
    remember({ 'vo-fold-plugin-list': '1' });
    const html = renderToStaticMarkup(<PluginsPanel inventory={INVENTORY} />);
    expect(html).toContain('class="plugins plugins--list-folded"');
    expect(html).toContain('data-testid="unfold-plugin-list"');
    expect(html).not.toContain('Filter plugins and tools');
  });
});
