import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { AgentView, HelperView, ProjectInfo } from '../shared/types';
import { AgentCard } from './AgentCard';
import {
  FlowView,
  agentForTarget,
  helperFlow,
  leadFlow,
  nextViewed,
  helperBanner,
  leadBanner,
  moreLabel,
  shownHelpers,
} from './FlowView';

const NOW = 1_000_000;

const agent = (id: string, more: Partial<AgentView> = {}): AgentView => ({
  id,
  name: `${id[0].toUpperCase()}${id.slice(1)}y`,
  project: id,
  task: 'a task',
  status: 'idle',
  startedAt: 1,
  activity: [],
  mode: 'manual',
  modeSource: 'global',
  defaultMode: 'manual',
  approvals: [],
  ...more,
});

const helper = (id: string, more: Partial<HelperView> = {}): HelperView => ({
  id,
  description: `Helper ${id}`,
  status: 'working',
  startedAt: NOW - 60_000,
  ...more,
});

const projects: ProjectInfo[] = [
  { name: 'billing', path: '/dev/billing' },
  { name: 'jobs', path: '/c/jobs', chat: true },
];

describe('the links of the Flow', () => {
  it('moves down when the main boss hands a lead work, up when its report goes back', () => {
    expect(
      leadFlow(agent('a', { lastOrder: NOW - 1000, status: 'working' }), NOW),
    ).toBe('down');
    expect(
      leadFlow(
        agent('a', { lastOrder: NOW - 9000, lastReport: NOW - 500 }),
        NOW,
      ),
    ).toBe('up');
    expect(
      leadFlow(agent('a', { lastOrder: NOW - 9000, status: 'working' }), NOW),
    ).toBe('active');
    expect(leadFlow(agent('a'), NOW)).toBe('idle');
  });

  it('moves down as a helper starts, glows while it works, and moves up as it ends', () => {
    expect(helperFlow(helper('h', { startedAt: NOW - 1000 }), NOW)).toBe(
      'down',
    );
    expect(helperFlow(helper('h'), NOW)).toBe('active');
    expect(
      helperFlow(helper('h', { status: 'done', endedAt: NOW - 1000 }), NOW),
    ).toBe('up');
    expect(
      helperFlow(helper('h', { status: 'done', endedAt: NOW - 60_000 }), NOW),
    ).toBe('idle');
  });

  const six = () =>
    agent('a', {
      helpers: [
        helper('1', { status: 'done', endedAt: NOW - 60_000 }),
        helper('2'),
        helper('3', { status: 'failed', endedAt: NOW - 60_000 }),
        helper('4', { status: 'done', endedAt: NOW - 60_000 }),
        helper('5'),
        helper('6', { status: 'done', endedAt: NOW - 60_000 }),
      ],
    });

  it('shows only the latest working helper, the rest (and the finished) folded away', () => {
    const { shown, more, finished } = shownHelpers(six(), false, NOW);
    expect(shown.map((h) => h.id)).toEqual(['5']);
    expect(more).toBe(5);
    expect(finished).toBe(4);
    expect(moreLabel(more, finished)).toBe('+5 more (4 finished)');
  });

  it('shows them all when unfolded, working ones first', () => {
    const { shown, more } = shownHelpers(six(), true, NOW);
    expect(shown.map((h) => h.id)).toEqual(['5', '2', '6', '4', '3', '1']);
    expect(more).toBe(0);
  });

  it('archives a finished helper once its report has gone up', () => {
    const just = agent('a', {
      helpers: [helper('1', { status: 'done', endedAt: NOW - 1000 })],
    });
    expect(shownHelpers(just, false, NOW).shown.map((h) => h.id)).toEqual([
      '1',
    ]);
    const later = shownHelpers(just, false, NOW + 60_000);
    expect(later.shown).toEqual([]);
    expect(later.more).toBe(1);
    expect(moreLabel(later.more, later.finished)).toBe('+1 more (1 finished)');
  });
});

describe('the Flow view', () => {
  const render = (props: Partial<Parameters<typeof FlowView>[0]> = {}) =>
    renderToStaticMarkup(
      <FlowView
        agents={[
          agent('billing', {
            status: 'working',
            lastOrder: NOW - 1000,
            helpers: [
              helper('h1', {
                description: 'Read the invoices',
                lastTool: 'Read',
              }),
            ],
          }),
          agent('jobs', { lastReport: NOW - 2000 }),
        ]}
        projects={projects}
        orchestratorBusy
        orchestratorTurn="report"
        onTarget={() => {}}
        availableModels={[]}
        now={NOW}
        {...props}
      />,
    );

  it('draws you, the main boss, each lead (chats first) and their helpers', () => {
    const html = render();
    expect(html).toMatch(
      /class="flow-you">You<.*data-testid="flow-node-boss".*data-testid="flow-node-jobs".*data-testid="flow-node-billing".*data-testid="flow-node-billing-h1"/s,
    );
    expect(html).toContain('Main boss');
    expect(html).toContain('Telling you a report');
    // Each lead by its name and role, its project (or chat) under it.
    expect(html).toMatch(
      /Jobsy<span class="agent-role"> · mini boss<\/span><\/span><span class="flow-project">jobs · chat<\/span><span class="flow-sub flow-now"[^>]*>Done, waiting/,
    );
    expect(html).toContain('Read the invoices');
    expect(html).toContain('Working · Read');
  });

  it('shows, in one line, what each lead and helper is on right now', () => {
    const html = render({
      agents: [
        agent('billing', {
          status: 'working',
          activity: [
            { time: 1, kind: 'agent', text: 'Looking at the invoices' },
            { time: 2, kind: 'tool', text: 'Bash: npm test -- invoices' },
            { time: 3, kind: 'note', text: 'Mode set to Auto' },
          ] as never,
          helpers: [helper('h1', { lastTool: 'Grep' })],
        }),
        agent('jobs', { status: 'working' }),
      ],
    });
    // A lead at work: its latest tool call or words, whole in the tooltip.
    expect(html).toMatch(
      /title="Bash: npm test -- invoices" data-testid="flow-now-billing">Bash: npm test -- invoices</,
    );
    // Nothing said yet: its status.
    expect(html).toMatch(/data-testid="flow-now-jobs">Working</);
    // A helper: its description, then its last tool.
    expect(html).toMatch(
      /title="Helper h1">Helper h1<\/span><span class="flow-sub flow-now"[^>]*data-testid="flow-now-billing-h1">Working · Grep</,
    );
    // Screen readers hear it too.
    expect(html).toMatch(
      /aria-label="Show Billingy, the mini boss of billing. Bash: npm test -- invoices. Mode:/,
    );
    expect(html).toContain(
      'aria-label="Billingy&#x27;s helper: Helper h1. Working · Grep"',
    );
  });

  it('puts waiting for your OK before what a lead is doing', () => {
    const busy = agent('billing', {
      status: 'working',
      activity: [{ time: 1, kind: 'tool', text: 'Read a.ts' }] as never,
    });
    expect(leadBanner(busy)).toBe('Read a.ts');
    expect(
      leadBanner({
        ...busy,
        approvals: [{ id: 'x', action: 'run a command' }] as never,
      }),
    ).toBe('Needs your OK');
    // Its words are gone once it stops: its status.
    expect(leadBanner({ ...busy, status: 'stopped' })).toBe('Stopped');
    expect(helperBanner(helper('h', { status: 'failed' }))).toBe('Failed');
    expect(helperBanner(helper('h'))).toBe('Working');
  });

  it('lights each link the way things are going', () => {
    const html = render();
    expect(html).toMatch(/data-testid="flow-link-you" data-flow="up"/);
    expect(html).toMatch(/data-testid="flow-link-billing" data-flow="down"/);
    expect(html).toMatch(/data-testid="flow-link-jobs" data-flow="up"/);
    expect(html).toMatch(
      /data-testid="flow-link-billing-h1" data-flow="active"/,
    );
    // A lead at work glows; the main boss too while it works.
    expect(html).toMatch(
      /class="flow-node flow-node--lead flow-node--active"[^>]*data-testid="flow-node-billing"/,
    );
    expect(html).toMatch(/class="flow-node flow-node--boss flow-node--active/);
    const quiet = render({
      orchestratorBusy: false,
      orchestratorTurn: undefined,
    });
    expect(quiet).toMatch(/data-testid="flow-link-you" data-flow="idle"/);
  });

  it('shows a lead whose helpers still work as waiting for them, and glowing', () => {
    const html = render({
      agents: [agent('billing', { status: 'idle', helpers: [helper('h1')] })],
    });
    expect(html).toMatch(
      /billing<\/span><span class="flow-sub flow-now"[^>]*>Waiting for helpers/,
    );
    expect(html).toMatch(
      /flow-node--lead flow-node--active"[^>]*data-testid="flow-node-billing"/,
    );
  });

  it('marks the one you talk to, and a lead that needs your OK', () => {
    const html = render({
      target: { project: 'billing' },
      agents: [
        agent('billing', {
          approvals: [
            { id: 'x', action: 'run a command', detail: 'ls', time: 1 },
          ] as never,
        }),
      ],
    });
    expect(html).toMatch(
      /flow-node--waiting flow-node--selected"[^>]*aria-current="true"[^>]*data-testid="flow-node-billing"/,
    );
    expect(html).toContain('Needs your OK');
    expect(html).not.toMatch(/flow-node--boss[^"]*flow-node--selected/);
  });

  it('says how to get going when there are no leads', () => {
    const html = render({ agents: [], target: undefined });
    expect(html).toContain('No mini bosses yet');
    expect(html).toMatch(/flow-node--boss[^"]*flow-node--selected/);
    expect(html).not.toContain('data-testid="flow-panel"');
  });

  it('shows each lead’s mode on its node, and says it to screen readers', () => {
    const html = render({
      agents: [
        agent('billing', { mode: 'auto', modeSource: 'agent' }),
        agent('jobs', { mode: 'bypass', modeSource: 'agent' }),
      ],
    });
    expect(html).toMatch(
      /<span class="flow-mode" data-testid="flow-mode-billing">Auto<\/span>/,
    );
    // Bypass stands out, as on the cards.
    expect(html).toMatch(
      /<span class="flow-mode flow-mode--bypass" data-testid="flow-mode-jobs">Bypass<\/span>/,
    );
    expect(html).toMatch(
      /aria-label="Show Billingy, the mini boss of billing. Done, waiting. Mode: Auto. Model: [^"]+"[^>]*data-testid="flow-node-billing"/,
    );
    // The buttons are reachable: the tree is a group, not a picture.
    expect(html).toMatch(/<svg class="flow-svg"[^>]*role="group"/);
  });

  it('shows each lead’s model beside its mode: its own, else the default', () => {
    const models = [
      { id: 'claude-opus-5-5', name: 'Opus 5.5', efforts: [] },
      { id: 'claude-sonnet-5-5', name: 'Sonnet 5.5', efforts: [] },
    ];
    const html = renderToStaticMarkup(
      <FlowView
        agents={[
          agent('billing', { model: 'claude-sonnet-5-5' }),
          agent('jobs'),
        ]}
        projects={[]}
        orchestratorBusy={false}
        onTarget={() => {}}
        availableModels={models}
        defaultModel="claude-opus-5-5"
        now={0}
      />,
    );
    expect(html).toMatch(/data-testid="flow-model-billing">Sonnet 5.5<\/span>/);
    expect(html).toMatch(/data-testid="flow-model-jobs">Opus 5.5<\/span>/);
    expect(html).toContain('Model: Sonnet 5.5');
  });

  it('shows the model a lead’s session runs on when none is picked', () => {
    const html = renderToStaticMarkup(
      <FlowView
        agents={[agent('jobs', { activeModel: 'claude-opus-5-5' })]}
        projects={[]}
        orchestratorBusy={false}
        onTarget={() => {}}
        availableModels={[
          { id: 'claude-opus-5-5', name: 'Opus 5.5', efforts: [] },
        ]}
        now={0}
      />,
    );
    expect(html).toMatch(/data-testid="flow-model-jobs">Opus 5.5<\/span>/);
  });
});

describe('the picked lead’s card in the Flow', () => {
  const render = (props: Partial<Parameters<typeof FlowView>[0]> = {}) =>
    renderToStaticMarkup(
      <FlowView
        agents={[
          agent('billing', {
            status: 'working',
            helpers: [helper('h1', { description: 'Read the invoices' })],
          }),
          agent('jobs'),
        ]}
        projects={projects}
        orchestratorBusy={false}
        onTarget={() => {}}
        availableModels={[]}
        now={NOW}
        {...props}
      />,
    );
  const panel = (html: string) =>
    html.slice(html.indexOf('data-testid="flow-panel"'));

  it('shows the full card of the lead you picked, after the Flow', () => {
    const html = render({ target: { agent: 'jobs' } });
    expect(html).toMatch(
      /data-testid="flow-view".*data-testid="flow-panel".*class="card targeted" data-testid="card-jobs"/s,
    );
    // Only that one card, with its controls (mode, model, stop) a click away.
    expect(html.match(/<article /g)).toHaveLength(1);
    expect(panel(html)).toContain('data-testid="toggle-controls"');
    expect(panel(html)).not.toContain('Pick a mini boss');
  });

  it('shows a lead’s card and says its helpers share its mode, when one of them is picked', () => {
    const html = render({ target: { agent: 'billing' } });
    expect(panel(html)).toContain('Its helpers run in Billingy’s mode too.');
    expect(panel(html)).toContain('data-testid="card-billing"');
    expect(html).toMatch(
      /flow-node--selected"[^>]*aria-current="true"[^>]*data-testid="flow-node-billing"/,
    );
  });

  it('picks a helper’s lead when the helper is clicked, as helpers have no mode of their own', () => {
    const html = render();
    expect(html).toMatch(
      /data-testid="flow-node-billing-h1" data-picks="billing"/,
    );
    expect(html).toMatch(
      /data-testid="flow-node-billing" data-picks="billing"/,
    );
    // The main boss picks Home: no lead.
    expect(html).not.toMatch(/data-testid="flow-node-boss" data-picks/);
  });

  it('never lets a click on the card send the chat Home', () => {
    const html = render({ target: { agent: 'jobs' } });
    // No Talking button to click off, and no hint that a click on the
    // card stops talking.
    expect(panel(html)).not.toContain('data-testid="target"');
    expect(panel(html)).not.toContain('title="Talking to this agent');
    expect(panel(html)).not.toContain('title="Click to talk');
    // On the cards grid only its button toggles: a click on the card
    // itself no longer talks to it, so it has no hint saying so.
    const grid = renderToStaticMarkup(
      <AgentCard agent={agent('jobs')} targeted availableModels={[]} />,
    );
    expect(grid).toContain('data-testid="target"');
    expect(grid).not.toContain('Click to go back to the orchestrator.');
    expect(grid).not.toContain('title="Click to talk');
  });

  it('lets the card start talking to its lead, when the chat talks to it only through its project', () => {
    const html = render({ target: { project: 'jobs' } });
    expect(panel(html)).toMatch(
      /class="card" data-testid="card-jobs".*data-testid="target">.*<span>Talk to it<\/span>/s,
    );
  });

  it('shows a stopped lead’s card with Start again, and no controls', () => {
    const html = render({
      target: { agent: 'billing' },
      agents: [agent('billing', { status: 'stopped', lastResult: 'Paid.' })],
    });
    expect(panel(html)).toContain('data-testid="card-billing"');
    expect(panel(html)).toContain('data-testid="restart-agent"');
    expect(panel(html)).toContain('data-testid="toggle-logs"');
    expect(panel(html)).toContain('Paid.');
    expect(panel(html)).not.toContain('data-testid="toggle-controls"');
    expect(html).toMatch(
      /flow-node--selected"[^>]*data-testid="flow-node-billing"/,
    );
  });

  it('shows the same default model and thinking on the card as the cards grid', () => {
    const html = render({
      target: { agent: 'jobs' },
      availableModels: [
        { id: 'sonnet', name: 'Sonnet', efforts: ['low', 'high'] },
      ],
      defaultModel: 'sonnet',
      defaultEffort: 'high',
    });
    expect(panel(html)).toContain(
      '<span class="meta-chip">Sonnet · High</span>',
    );
  });

  it('shows a lead’s approvals on its card, with Allow and Deny', () => {
    const html = render({
      target: { agent: 'jobs' },
      agents: [
        agent('jobs', {
          approvals: [
            {
              id: 'x',
              action: 'run npm test',
              detail: 'Bash: npm test',
              full: 'npm test',
              time: 1,
            },
          ],
        }),
      ],
    });
    expect(panel(html)).toContain('data-testid="approval-allow"');
    expect(panel(html)).toContain('data-testid="approval-deny"');
  });

  it('shows no card at Home, only a line saying to pick a lead', () => {
    const html = render({ target: undefined });
    expect(html).not.toContain('<article ');
    expect(panel(html)).toContain(
      'Pick a mini boss to see and change its mode, model and approvals.',
    );
  });

  it('shows no card, and rings nothing, for a project with no lead yet', () => {
    const html = render({ target: { project: 'nope' } });
    expect(html).not.toContain('<article ');
    expect(panel(html)).toContain('Pick a mini boss');
    expect(html).not.toContain('flow-node--selected');
  });

  it('shows the card of the agent the chat talks to when a project is picked', () => {
    const html = render({
      target: { project: 'billing' },
      agents: [
        agent('billing', { status: 'stopped', startedAt: 1 }),
        agent('billing#2', { project: 'billing', startedAt: 2 }),
      ],
    });
    expect(html).toContain('data-testid="card-billing#2"');
    expect(html).not.toContain('data-testid="card-billing"');
    expect(html).toMatch(
      /flow-node--selected"[^>]*data-testid="flow-node-billing#2"/,
    );
  });
});

describe('the agent a chat target points at', () => {
  const agents = [
    agent('billing', { status: 'stopped', startedAt: 1 }),
    agent('billing#2', { project: 'billing', startedAt: 2 }),
    agent('billing#3', { project: 'billing', status: 'error', startedAt: 3 }),
    agent('jobs', { status: 'stopped', startedAt: 1 }),
    agent('jobs#2', { project: 'jobs', status: 'stopped', startedAt: 2 }),
  ];

  it('is the agent picked', () => {
    expect(agentForTarget(agents, { agent: 'billing' })?.id).toBe('billing');
    expect(agentForTarget(agents, { agent: 'gone' })).toBeUndefined();
  });

  it('is a project’s latest running agent, else its latest', () => {
    expect(agentForTarget(agents, { project: 'billing' })?.id).toBe(
      'billing#2',
    );
    expect(agentForTarget(agents, { project: 'jobs' })?.id).toBe('jobs#2');
    expect(agentForTarget(agents, { project: 'none' })).toBeUndefined();
  });

  it('is none at Home', () => {
    expect(agentForTarget(agents, undefined)).toBeUndefined();
  });
});

describe('the lead whose card the Flow shows, after the chat target changed', () => {
  const agents = [
    agent('billing'),
    agent('jobs', { status: 'stopped' }),
    agent('jobs#2', { project: 'jobs', status: 'error', startedAt: 2 }),
  ];

  it('follows the chat when it moves to another agent, wherever it was picked', () => {
    expect(nextViewed('jobs', agents, { agent: 'billing' })).toBe('billing');
    expect(nextViewed(undefined, agents, { project: 'billing' })).toBe(
      'billing',
    );
  });

  it('keeps a lead’s card when it stopped and the chat went Home', () => {
    // Its Stop button sends the chat Home: Start again must stay in reach.
    expect(nextViewed('jobs', agents, undefined)).toBe('jobs');
    expect(nextViewed('jobs#2', agents, undefined)).toBe('jobs#2');
  });

  it('drops a running lead’s card when the user went Home', () => {
    expect(nextViewed('billing', agents, undefined)).toBeUndefined();
    expect(nextViewed(undefined, agents, undefined)).toBeUndefined();
    expect(nextViewed('gone', agents, undefined)).toBeUndefined();
  });

  it('drops the card for a project with no lead yet', () => {
    expect(nextViewed('jobs', agents, { project: 'nope' })).toBeUndefined();
  });
});

describe('a card’s helpers', () => {
  it('shows only the latest working helper, the rest behind a toggle', () => {
    const html = renderToStaticMarkup(
      <AgentCard
        agent={agent('billing', {
          helpers: [
            helper('1', { status: 'done', endedAt: NOW - 60_000 }),
            helper('2', { description: 'Check the tests' }),
            helper('3', { description: 'Read the invoices', lastTool: 'Read' }),
          ],
        })}
        targeted={false}
        availableModels={[]}
      />,
    );
    expect(html).toContain('Read the invoices');
    expect(html).not.toContain('Check the tests');
    expect(html).toMatch(
      /data-testid="toggle-helpers">\+2 more \(1 finished\)/,
    );
  });

  it('says how many finished when none works', () => {
    const html = renderToStaticMarkup(
      <AgentCard
        agent={agent('billing', {
          helpers: [helper('1', { status: 'done', endedAt: 1 })],
        })}
        targeted={false}
        availableModels={[]}
      />,
    );
    expect(html).toMatch(/data-testid="toggle-helpers">1 finished helper</);
  });
});
