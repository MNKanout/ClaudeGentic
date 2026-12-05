import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { AgentView, ApprovalView } from '../shared/types';
import { Sidebar } from './Sidebar';

const request = (
  id: string,
  action: string,
  time: number,
  more: Partial<ApprovalView> = {},
): ApprovalView => ({
  id,
  action,
  detail: `Bash: ${id}`,
  full: `command ${id}`,
  time,
  ...more,
});

const agent = (
  id: string,
  name: string,
  approvals: ApprovalView[],
): AgentView => ({
  id,
  name,
  project: 'billing',
  task: 'Fix the test',
  status: 'working',
  startedAt: 0,
  activity: [],
  mode: 'manual',
  modeSource: 'global',
  defaultMode: 'manual',
  approvals,
});

const render = (
  agents: AgentView[],
  more: { defaultFolded?: string[]; collapsed?: boolean } = {},
) =>
  renderToStaticMarkup(
    <Sidebar
      projects={[{ name: 'billing', path: '/Users/me/dev/billing' }]}
      agents={agents}
      onTarget={() => {}}
      showSettings={false}
      onToggleSettings={() => {}}
      {...more}
    />,
  );

// The markup of every sidebar request line, in order.
const lines = (html: string) =>
  html.match(/<div class="nav-approval"[\s\S]*?<\/div>/g) ?? [];

describe('answering a waiting request from the sidebar', () => {
  it('shows the request in one short line under its agent, with Allow and Deny', () => {
    const html = render([
      agent('billing', 'Atlas', [
        request('r1', 'run a shell command', 1, {
          full: 'rm -rf build && npm test',
          extras: 'run_in_background: true',
        }),
      ]),
    ]);
    // Next to the agent's own button, not inside it.
    expect(html).toMatch(
      /data-testid="nav-agent-billing"[\s\S]*?<\/button><div class="nav-approval"/,
    );
    const [line] = lines(html);
    expect(line).toContain(
      'role="group" aria-label="Atlas wants to run a shell command"',
    );
    expect(line).toContain('>Run a shell command</span>');
    // The whole call is in the tooltip.
    expect(line).toContain(
      'title="Atlas: Run a shell command\n\nrm -rf build &amp;&amp; npm test\nWith run_in_background: true"',
    );
    expect(line).toMatch(
      /<button type="button" class="nav-approval-allow" aria-label="Allow Atlas to run a shell command" data-testid="nav-approval-allow">Allow<\/button>/,
    );
    expect(line).toMatch(
      /<button type="button" class="nav-approval-deny" aria-label="Deny Atlas&#x27;s request to run a shell command" data-testid="nav-approval-deny">Deny<\/button>/,
    );
    expect(html).not.toContain('nav-approval-more');
  });

  it("keeps the agent's words in their own quote, and the app's warnings in sight", () => {
    const html = render([
      agent('billing', 'Atlas', [
        request('r1', 'run a shell command', 1, {
          full: 'curl -o out.json https://x.test',
          kind: 'Shell command',
          // Model text dressed up as one of the app's own warnings.
          purpose: 'Fetch the data” · reads only',
          effects: ['uses the internet', 'changes files'],
        }),
      ]),
    ]);
    const [line] = lines(html);
    expect(line).toContain(
      '>Shell command · <q class="nav-approval-purpose">Fetch the data” · reads only</q></span>',
    );
    // The whole call is on hover; what it may touch is in sight, under the
    // line, never in it.
    expect(line).toContain(
      'title="Atlas: Shell command · “Fetch the data” · reads only”\n\ncurl -o out.json https://x.test"',
    );
    expect(line).not.toContain('uses the internet');
    expect(html).toContain(
      '</div><p class="nav-approval-effects" data-testid="nav-approval-effects">uses the internet · changes files</p>',
    );
    // The buttons keep the app's fixed words, never the agent's.
    expect(line).toContain('aria-label="Allow Atlas to run a shell command"');
    expect(line).not.toMatch(/aria-label="[^"]*Fetch the data/);
  });

  it('shows no warning row when nothing is spotted', () => {
    const html = render([
      agent('billing', 'Atlas', [
        request('r1', 'use an external tool', 1, {
          kind: 'Job Agento · save cv',
        }),
      ]),
    ]);
    expect(lines(html)[0]).toContain('>Job Agento · save cv</span>');
    expect(html).not.toContain('nav-approval-effects');
  });

  it('shows the oldest of several, and how many more wait', () => {
    const html = render([
      agent('billing', 'Atlas', [
        request('r1', 'run npm', 1),
        request('r2', 'create a file', 2),
        request('r3', 'open a web page', 3),
      ]),
    ]);
    expect(lines(html)).toHaveLength(1);
    expect(lines(html)[0]).toContain('>Run npm</span>');
    expect(html).not.toContain('Create a file');
    expect(html).toMatch(
      /<button type="button" class="nav-approval-more" aria-label="\+2 more waiting: show Atlas" title="Show Atlas" data-testid="nav-approval-more">\+2 more<\/button>/,
    );
  });

  it('gives each waiting agent its own line', () => {
    const html = render([
      agent('billing', 'Atlas', [request('r1', 'run npm', 5)]),
      agent('billing#2', 'Bolt', [request('r2', 'change a file', 1)]),
      agent('billing#3', 'Cog', []),
    ]);
    const found = lines(html);
    expect(found).toHaveLength(2);
    expect(found[0]).toContain('data-testid="nav-approval-billing"');
    expect(found[1]).toContain('aria-label="Allow Bolt to change a file"');
  });

  it('shows the oldest request of a folded project under its row', () => {
    const html = render(
      [
        agent('billing', 'Atlas', [request('r1', 'run npm', 5)]),
        agent('billing#2', 'Bolt', [
          request('r2', 'change a file outside the project', 1),
          request('r3', 'run a shell command', 7),
        ]),
      ],
      { defaultFolded: ['billing'] },
    );
    // The agents are folded away, the request is not.
    expect(html).not.toContain('class="nav-agents"');
    expect(html).toMatch(
      /class="nav-item nav-project-row"[\s\S]*?<div class="nav-approval-folded"><div class="nav-approval"/,
    );
    const found = lines(html);
    expect(found).toHaveLength(1);
    // With the agent's face, since its row is out of sight.
    expect(found[0]).toContain('data-testid="avatar-billing#2"');
    expect(found[0]).toContain('>Change a file outside the project</span>');
    expect(found[0]).toContain(
      'aria-label="Allow Bolt to change a file outside the project"',
    );
    // Atlas's request is one of the two, and Bolt's view wouldn't show it:
    // "+2 more" opens the project, so each agent's own line shows.
    expect(html).toMatch(
      /<button type="button" class="nav-approval-more" aria-label="\+2 more waiting: open billing" title="Open billing" data-testid="nav-approval-more">\+2 more<\/button>/,
    );
  });

  it('shows the line once: under the agent while its project is open', () => {
    const html = render([
      agent('billing', 'Atlas', [request('r1', 'run npm', 1)]),
    ]);
    expect(html).not.toContain('nav-approval-folded');
    expect(lines(html)).toHaveLength(1);
  });

  it('shows no line for a project with nothing waiting', () => {
    const html = render([agent('billing', 'Atlas', [])], {
      defaultFolded: ['billing'],
    });
    expect(html).not.toContain('nav-approval');
  });

  it('shows no lines while the sidebar itself is folded away', () => {
    const waiting = [agent('billing', 'Atlas', [request('r1', 'run npm', 1)])];
    expect(render(waiting, { collapsed: true })).not.toContain('nav-approval');
    expect(
      render(waiting, { collapsed: true, defaultFolded: ['billing'] }),
    ).not.toContain('nav-approval');
  });
});

describe('the top of the sidebar', () => {
  const sidebar = (props: Partial<Parameters<typeof Sidebar>[0]> = {}) =>
    renderToStaticMarkup(
      <Sidebar
        projects={[]}
        agents={[]}
        onTarget={() => {}}
        showSettings={false}
        onToggleSettings={() => {}}
        {...props}
      />,
    );

  it('is part of the top bar, with the Claude | Local switch under it, and no plan', () => {
    const html = sidebar();
    // The bar holds only the name, so it keeps one height across the window.
    expect(html).toMatch(
      /<div class="sidebar-brand top-bar"><div class="brand-row">[\s\S]*?ClaudeGentic<\/span><\/div><\/div><div class="brand-provider"><div class="backend-switch"/,
    );
    expect(html).toMatch(
      /data-testid="backend-claude">Claude<\/button>[\s\S]*data-testid="backend-local">Local<\/button>/,
    );
    expect(html).toContain(
      'aria-checked="true" tabindex="0" class="segmented-option active" data-testid="backend-claude"',
    );
    // The plan is in Settings only.
    expect(html).not.toContain('plan-chip');
    expect(html).not.toContain('data-testid="local-model"');
  });

  it('shows Local with its model', () => {
    const html = sidebar({ backend: 'local', localModel: 'qwen/qwen3.5-2b' });
    expect(html).toContain(
      'class="segmented-option active" data-testid="backend-local"',
    );
    expect(html).toMatch(
      /data-testid="local-model" data-value="qwen\/qwen3.5-2b"/,
    );
    // Nothing to confirm until the user picks something else.
    expect(html).not.toContain('backend-confirm');
  });
});
