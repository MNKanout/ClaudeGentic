import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { PluginInventory } from '../shared/types';
import { PluginsPanel } from './PluginsView';
import { Sidebar } from './Sidebar';

const INVENTORY: PluginInventory = {
  plugins: [
    {
      id: 'jobagento@jobagento',
      name: 'jobagento',
      displayName: 'JobAgento',
      version: '0.6.6',
      description: 'Finds jobs and tailors your CV.',
      author: 'Nour',
      marketplace: 'jobagento',
      enabledInClaudeCode: true,
      folder: '~/.claude/plugins/cache/jobagento/jobagento/0.6.6',
      skills: [],
      commands: [{ name: 'find-and-apply', description: 'Start a run' }],
      agents: [{ name: 'cvWriter' }],
      hooks: ['SessionStart'],
      servers: [
        {
          name: 'jobagento',
          kind: 'online',
          runs: 'https://mcp.jobagento.com/mcp',
        },
        {
          name: 'playwright',
          kind: 'local',
          runs: 'python3 scripts/playwright_mcp.py',
          browser: true,
          usesKey: true,
        },
      ],
    },
    {
      id: 'voicemode@voicemode',
      name: 'voicemode',
      displayName: 'voicemode',
      marketplace: 'voicemode',
      enabledInClaudeCode: false,
      folder: '~/x',
      skills: [{ name: 'talk' }],
      commands: [],
      agents: [],
      hooks: [],
      servers: [],
    },
  ],
  servers: [
    {
      name: 'Canva',
      kind: 'online',
      runs: 'https://mcp.canva.com/mcp',
      scope: '~/dev/job-app',
    },
  ],
  builtIn: [
    {
      name: 'Web fetch',
      description: 'Opens a web page.',
      reach: 'Any website',
    },
  ],
};

describe('the Plugins view', () => {
  const html = renderToStaticMarkup(<PluginsPanel inventory={INVENTORY} />);

  it('lists plugins, tool servers and built-in tools, like VS Code', () => {
    for (const title of ['Installed plugins', 'Tool servers', 'Built in'])
      expect(html).toContain(title);
    expect(html).toContain('data-testid="plugin-jobagento"');
    expect(html).toContain('data-testid="plugin-voicemode"');
    expect(html).toContain('data-testid="server-Canva"');
    expect(html).toContain('data-testid="builtin-Web fetch"');
  });

  it('shows whether each plugin is on in Claude Code, and which can drive a browser', () => {
    expect(html).toMatch(
      /data-testid="plugin-jobagento".*?On in Claude Code.*?Browser/,
    );
    expect(html).toMatch(/data-testid="plugin-voicemode".*?Off in Claude Code/);
  });

  it('shows the first plugin in detail: its tool servers, commands, agents and hooks', () => {
    const details = html.slice(html.indexOf('data-testid="plugin-details"'));
    expect(details).toContain('JobAgento');
    expect(details).toContain('data-testid="not-running-note"');
    expect(details).toContain('data-testid="server-line-playwright"');
    expect(details).toContain('python3 scripts/playwright_mcp.py');
    expect(details).toContain('Uses a key');
    expect(details).toContain('<code>/find-and-apply</code>');
    expect(details).toContain('cvWriter');
    expect(details).toContain('SessionStart');
  });

  it('shows a standalone tool server or a built-in tool when picked', () => {
    const server = renderToStaticMarkup(
      <PluginsPanel
        inventory={INVENTORY}
        initialPick={{ kind: 'server', key: '~/dev/job-app\u0000Canva' }}
      />,
    );
    expect(server).toMatch(
      /Tool server added in Claude Code.*?~\/dev\/job-app/,
    );
    const tool = renderToStaticMarkup(
      <PluginsPanel
        inventory={INVENTORY}
        initialPick={{ kind: 'builtin', name: 'Web fetch' }}
      />,
    );
    expect(tool).toContain('Built in to Claude Code');
    expect(tool).toContain('Any website');
  });
});

describe('the sidebar', () => {
  it('has a Plugins entry under Home, marked while the view is open', () => {
    const html = renderToStaticMarkup(
      <Sidebar
        auth={{ status: 'signed-in' }}
        projects={[]}
        agents={[]}
        onTarget={() => {}}
        showSettings={false}
        onToggleSettings={() => {}}
        pluginsOpen
        onOpenPlugins={() => {}}
      />,
    );
    expect(html).toMatch(/data-testid="nav-home".*data-testid="nav-plugins"/s);
    expect(html).toMatch(
      /class="nav-item active" aria-current="page"[^>]*data-testid="nav-plugins"/,
    );
    expect(html).not.toMatch(
      /class="nav-item active"[^>]*data-testid="nav-home"/,
    );
  });
});
