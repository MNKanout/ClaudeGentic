import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { AgentView, ApprovalView } from '../shared/types';
import { AgentCard } from './AgentCard';
import { ApprovalSummary } from './ApprovalSummary';

const request = (more: Partial<ApprovalView> = {}): ApprovalView => ({
  id: 'r1',
  action: 'run a shell command',
  detail: 'Bash: find . -type f | wc -l',
  full: 'find . -type f | wc -l',
  time: 1,
  ...more,
});

const card = (approval: ApprovalView) =>
  renderToStaticMarkup(
    <AgentCard
      agent={
        {
          id: 'jobs',
          name: 'Jobsy',
          project: 'jobs',
          task: 'a task',
          status: 'working',
          startedAt: 1,
          activity: [],
          mode: 'manual',
          modeSource: 'global',
          defaultMode: 'manual',
          approvals: [approval],
        } satisfies AgentView
      }
      targeted={false}
      availableModels={[]}
    />,
  );

describe('the short approval card', () => {
  it('shows what it is and what it is for, then what it may touch', () => {
    const html = card(
      request({
        kind: 'Shell command',
        purpose: 'Count the files in the folder',
        effects: ['uses the internet', 'changes files'],
      }),
    );
    expect(html).toContain(
      'Shell command · <q class="approval-purpose" title="In the agent&#x27;s own words: Count the files in the folder" data-testid="approval-purpose">Count the files in the folder</q>',
    );
    // One line on the card; the whole of it on hover.
    expect(html).toContain(
      'title="Shell command · “Count the files in the folder”"',
    );
    expect(html).toContain(
      '<ul class="approval-effects" data-testid="approval-effects"><li class="approval-effect">uses the internet</li><li class="approval-effect">changes files</li></ul>',
    );
    // Allow and Deny are still there, answering this request.
    expect(html).toContain('data-testid="approval-allow"');
    expect(html).toContain('data-testid="approval-deny"');
  });

  it('folds the exact call away, closed, in a monospace box', () => {
    const html = card(request({ kind: 'Shell command' }));
    expect(html).toMatch(
      /<details class="approval-call"><summary>Show the exact call<\/summary><pre data-testid="approval-full">find \. -type f \| wc -l<\/pre><\/details>/,
    );
    expect(html).not.toMatch(/<details[^>]* open/);
  });

  it('keeps other fields in sight, outside the fold', () => {
    const html = renderToStaticMarkup(
      <ApprovalSummary
        approval={request({
          kind: 'Shell command',
          extras: 'run_in_background: true',
        })}
      />,
    );
    const extras = html.indexOf('data-testid="approval-extras"');
    expect(extras).toBeGreaterThan(-1);
    expect(extras).toBeLessThan(html.indexOf('<details'));
  });

  it('says nothing reassuring when nothing is spotted', () => {
    const html = renderToStaticMarkup(
      <ApprovalSummary approval={request({ kind: 'Job Agento · save cv' })} />,
    );
    expect(html).toContain('Job Agento · save cv');
    expect(html).not.toContain('approval-effects');
    expect(html).not.toContain('approval-purpose');
    expect(html).not.toMatch(/safe|harmless|no risk/i);
  });

  it('falls back to the spoken words for a request without a kind', () => {
    const html = renderToStaticMarkup(<ApprovalSummary approval={request()} />);
    expect(html).toContain('Wants to run a shell command');
  });
});
