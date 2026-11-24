import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { AgentView, HelperView, ProjectInfo } from '../shared/types';
import { FlowView, helperFlow, leadFlow, shownHelpers } from './FlowView';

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

  it('shows the working helpers first, then the latest that ended, a few at most', () => {
    const lead = agent('a', {
      helpers: [
        helper('1', { status: 'done' }),
        helper('2'),
        helper('3', { status: 'failed' }),
        helper('4', { status: 'done' }),
        helper('5'),
        helper('6', { status: 'done' }),
      ],
    });
    const { shown, more } = shownHelpers(lead);
    expect(shown.map((h) => h.id)).toEqual(['2', '5', '6', '4']);
    expect(more).toBe(2);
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
    expect(html).toMatch(
      /Jobsy <span class="flow-project">jobs · chat<\/span><\/span><span class="flow-sub">Done, waiting/,
    );
    expect(html).toContain('Read the invoices');
    expect(html).toContain('Working · Read');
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
      /billing<\/span><\/span><span class="flow-sub">Waiting for helpers/,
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
    expect(html).toContain('No leads yet');
    expect(html).toMatch(/flow-node--boss[^"]*flow-node--selected/);
  });
});
