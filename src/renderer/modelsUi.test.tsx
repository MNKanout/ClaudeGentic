import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { CLAUDE_FALLBACK_MODELS } from '../shared/models';
import type { AgentView, ModelOption } from '../shared/types';
import { AgentCard } from './AgentCard';
import { Login } from './Login';
import { Settings } from './Settings';
import { Sidebar } from './Sidebar';
import { Transcript } from './Transcript';

// The Claude models plus one with a fixed thinking budget (no effort).
const WITH_FIXED: ModelOption[] = [
  ...CLAUDE_FALLBACK_MODELS,
  { id: 'claude-fixed-1', name: 'Claude Fixed', efforts: [] },
];

const baseAgent = (overrides: Partial<AgentView> = {}): AgentView => ({
  id: overrides.id ?? overrides.project ?? 'billing',
  project: 'billing',
  task: 'Fix failing test',
  status: 'working',
  startedAt: 1000,
  activity: [],
  mode: 'manual',
  modeSource: 'global',
  defaultMode: 'manual',
  approvals: [],
  ...overrides,
});

describe('renderer UI components', () => {
  it('AgentCard defaults to a clean collapsed view hiding controls and raw logs while keeping approvals visible', () => {
    const html = renderToStaticMarkup(
      <AgentCard
        agent={baseAgent({
          id: 'billing#2',
          project: 'billing',
          task: 'Refactor invoice retry loop',
          activity: [{ time: 1000, text: 'Read: src/billing/retry.ts' }],
          approvals: [
            {
              id: 'app-1',
              action: 'run npm test',
              detail: 'Bash: npm test',
              full: 'npm test -- --watch=false',
              time: 1200,
            },
          ],
        })}
        targeted={false}
        availableModels={CLAUDE_FALLBACK_MODELS}
      />,
    );

    expect(html).toContain('data-testid="card-billing#2"');
    expect(html).toContain('data-testid="agent-task"');
    expect(html).toContain('Refactor invoice retry loop');
    expect(html).toContain('#2');
    expect(html).toContain('Working');
    // Approvals stay visible even when collapsed.
    expect(html).toContain('data-testid="approval"');
    expect(html).toContain('data-testid="approval-allow"');
    expect(html).toContain('data-testid="approval-deny"');
    expect(html).toContain('npm test -- --watch=false');
    // Controls and raw logs are hidden by default.
    expect(html).toContain('data-testid="toggle-controls"');
    expect(html).toContain('data-testid="toggle-logs"');
    expect(html).toContain('Logs (1)');
    expect(html).not.toContain('data-testid="agent-mode"');
    expect(html).not.toContain('data-testid="agent-model"');
    expect(html).not.toContain('data-testid="agent-effort"');
    expect(html).not.toContain('data-testid="agent-logs"');
    expect(html).not.toContain('Read: src/billing/retry.ts');
  });

  it('AgentCard expanded Controls drawer hides effort for fixed-effort models and shows Stop', () => {
    const haikuHtml = renderToStaticMarkup(
      <AgentCard
        agent={baseAgent({ model: 'haiku', status: 'working' })}
        targeted={false}
        availableModels={CLAUDE_FALLBACK_MODELS}
        defaultShowControls
      />,
    );
    expect(haikuHtml).toContain('data-testid="agent-mode"');
    expect(haikuHtml).toContain('data-testid="agent-model"');
    expect(haikuHtml).toContain('data-testid="stop-agent"');
    expect(haikuHtml).not.toContain('data-testid="agent-effort"');

    const opusHtml = renderToStaticMarkup(
      <AgentCard
        agent={baseAgent({
          model: 'opus',
          effort: 'xhigh',
          status: 'idle',
          lastResult: 'All 14 tests pass.',
        })}
        targeted={false}
        availableModels={CLAUDE_FALLBACK_MODELS}
        defaultModel="sonnet"
        defaultEffort="medium"
        defaultShowControls
      />,
    );
    expect(opusHtml).toContain('Done');
    expect(opusHtml).toContain('All 14 tests pass.');
    expect(opusHtml).toContain('data-testid="agent-effort"');
    expect(opusHtml).toContain('Default (Sonnet)');
    expect(opusHtml).toContain('Default (Medium)');
    expect(opusHtml).toContain('<option value="xhigh" selected="">Extra high');
    // Idle agents do not show Stop button.
    expect(opusHtml).not.toContain('data-testid="stop-agent"');

    // A fixed-budget model hides the effort dropdown too.
    const fixedAgyHtml = renderToStaticMarkup(
      <AgentCard
        agent={baseAgent({ model: 'claude-fixed-1' })}
        targeted={false}
        availableModels={WITH_FIXED}
        defaultShowControls
      />,
    );
    expect(fixedAgyHtml).not.toContain('data-testid="agent-effort"');
  });

  it('AgentCard expanded Logs drawer renders activity entries and empty state', () => {
    const withLogs = renderToStaticMarkup(
      <AgentCard
        agent={baseAgent({
          activity: [
            { time: 1000, text: 'Read: src/index.ts' },
            { time: 2000, text: 'Edit: src/app.ts' },
          ],
        })}
        targeted={false}
        availableModels={CLAUDE_FALLBACK_MODELS}
        defaultShowLogs
      />,
    );
    expect(withLogs).toContain('data-testid="agent-logs"');
    expect(withLogs).toContain('Read: src/index.ts');
    expect(withLogs).toContain('Edit: src/app.ts');

    const emptyLogs = renderToStaticMarkup(
      <AgentCard
        agent={baseAgent({ activity: [] })}
        targeted={false}
        availableModels={CLAUDE_FALLBACK_MODELS}
        defaultShowLogs
      />,
    );
    expect(emptyLogs).toContain('data-testid="agent-logs"');
    expect(emptyLogs).toContain('No activity logged yet.');
  });

  it('Sidebar shows Home, the added projects folded open with their agents, and Add project', () => {
    const html = renderToStaticMarkup(
      <Sidebar
        auth={{ status: 'signed-in', plan: 'Max' }}
        projects={[
          { name: 'billing', path: '/Users/me/dev/billing' },
          { name: 'frontend', path: '/Users/me/work/frontend' },
          { name: 'old', path: '/Volumes/gone/old', missing: true },
        ]}
        agents={[
          baseAgent({
            id: 'billing',
            project: 'billing',
            status: 'working',
            task: 'Fix checkout',
          }),
          baseAgent({
            id: 'billing#2',
            project: 'billing',
            status: 'starting',
            task: 'Audit PDFs',
            approvals: [
              {
                id: 'a1',
                action: 'run command',
                detail: 'Bash: rm -rf dist',
                full: 'rm -rf dist',
                time: 1000,
              },
            ],
          }),
          baseAgent({
            id: 'billing#3',
            project: 'billing',
            status: 'stopped',
            task: 'Old task',
          }),
        ]}
        target={{ agent: 'billing#2' }}
        onTarget={() => {}}
        showSettings={false}
        onToggleSettings={() => {}}
      />,
    );

    expect(html).toContain('data-testid="nav-home"');
    expect(html).toContain('data-testid="add-project"');
    expect(html).toContain('data-testid="nav-project-billing"');
    expect(html).toContain('data-testid="nav-project-frontend"');
    expect(html).toContain('data-testid="fold-billing"');
    expect(html).toContain('aria-expanded="true"');
    // Agents fold open under their project; the picked one is current.
    expect(html).toContain('data-testid="nav-agent-billing#2"');
    expect(html).toContain('Audit PDFs');
    expect(html).toMatch(
      /aria-current="page"[^>]*data-testid="nav-agent-billing#2"/,
    );
    // A stopped agent is shown but can't be picked.
    expect(html).toMatch(/disabled=""[^>]*data-testid="nav-agent-billing#3"/);
    // A missing folder can't be picked.
    expect(html).toMatch(/disabled=""[^>]*data-testid="target-project-old"/);
    expect(html).toContain('Pending approval');
    expect(html).toContain('2 active');
    expect(html).toContain('data-testid="remove-project-frontend"');
    expect(html).toContain('No agents yet');
    expect(html).not.toContain('Workspace');
    expect(html).toContain('data-testid="settings-toggle"');
  });

  it('Sidebar at Home with no projects invites adding one', () => {
    const html = renderToStaticMarkup(
      <Sidebar
        auth={{ status: 'signed-in' }}
        projects={[]}
        agents={[]}
        onTarget={() => {}}
        showSettings={false}
        onToggleSettings={() => {}}
      />,
    );
    expect(html).toMatch(/aria-current="page"[^>]*data-testid="nav-home"/);
    expect(html).toContain('data-testid="add-first-project"');
  });

  it('Transcript switches chat model/effort bar between Orchestrator and targeted Agent and shows target pill', () => {
    const orchHtml = renderToStaticMarkup(
      <Transcript
        entries={[
          { time: 1000, speaker: 'you', text: 'Check billing', via: 'voice' },
          { time: 1100, speaker: 'orchestrator', text: 'Starting billing.' },
          {
            time: 1200,
            speaker: 'system',
            text: 'Permission denied',
            tone: 'error',
          },
        ]}
        busy={true}
        availableModels={CLAUDE_FALLBACK_MODELS}
        orchestratorModel="haiku"
        onSend={() => {}}
      />,
    );
    expect(orchHtml).toContain('Orchestrator');
    expect(orchHtml).toContain('spoken');
    expect(orchHtml).toContain('Orchestrator is thinking…');
    expect(orchHtml).toContain('data-testid="chat-model"');
    expect(orchHtml).not.toContain('data-testid="chat-effort"');
    expect(orchHtml).not.toContain('data-testid="target-bar"');

    const targetedHtml = renderToStaticMarkup(
      <Transcript
        entries={[]}
        busy={false}
        target="billing#2"
        targetedAgent={baseAgent({
          id: 'billing#2',
          model: 'opus',
          effort: 'high',
        })}
        availableModels={WITH_FIXED}
        orchestratorModel="haiku"
        defaultAgentModel="sonnet"
        defaultAgentEffort="low"
        onSend={() => {}}
      />,
    );
    expect(targetedHtml).toContain('data-testid="target-bar"');
    expect(targetedHtml).toContain('data-testid="clear-target"');
    expect(targetedHtml).toContain('Agent: billing#2');
    expect(targetedHtml).toContain('Default (Sonnet)');
    expect(targetedHtml).toContain('Default (Low)');
    expect(targetedHtml).toContain('data-testid="chat-effort"');
    expect(targetedHtml).toContain('<option value="xhigh">Extra high</option>');
  });

  it('Settings shows the models, hides effort for fixed-effort models, and retains custom configured models', () => {
    const claudeHtml = renderToStaticMarkup(
      <Settings
        auth={{ status: 'signed-in', plan: 'Max' }}
        settings={{
          maxAgents: 4,
          orchestratorModel: 'haiku',
          agentModel: 'claude-custom-1',
        }}
        globalMode="manual"
        availableModels={CLAUDE_FALLBACK_MODELS}
        onClose={() => {}}
      />,
    );
    expect(claudeHtml).toContain('data-testid="settings"');
    expect(claudeHtml).toContain('data-testid="settings-close"');
    expect(claudeHtml).toContain('data-testid="orchestrator-model"');
    expect(claudeHtml).not.toContain('data-testid="orchestrator-effort"');
    expect(claudeHtml).toContain('claude-custom-1');
    expect(claudeHtml).not.toContain('data-testid="default-agent-effort"');

    const effortHtml = renderToStaticMarkup(
      <Settings
        auth={{ status: 'signed-in', plan: 'Max' }}
        settings={{
          maxAgents: 4,
          orchestratorModel: 'opus',
          orchestratorEffort: 'xhigh',
          agentModel: 'sonnet',
          agentEffort: 'high',
        }}
        globalMode="manual"
        availableModels={WITH_FIXED}
      />,
    );
    expect(effortHtml).toContain('data-testid="orchestrator-effort"');
    expect(effortHtml).toContain('data-testid="default-agent-effort"');
    expect(effortHtml).not.toContain('switch-provider');
  });

  it('Login offers the Claude sign-in and shows auth status messages', () => {
    const signingIn = renderToStaticMarkup(
      <Login
        auth={{
          status: 'signing-in',
          error: 'Browser timed out',
        }}
      />,
    );
    expect(signingIn).toContain('data-testid="login-screen"');
    expect(signingIn).toContain('data-testid="sign-in-claude"');
    expect(signingIn).not.toContain('antigravity');
    expect(signingIn).toContain('data-testid="auth-signing-in"');
    expect(signingIn).toContain('data-testid="auth-error"');
  });

  it('AgentCard drawers use card-drawer class and Bypass chip stays visible in collapsed view', () => {
    const controlsHtml = renderToStaticMarkup(
      <AgentCard
        agent={baseAgent({ mode: 'bypass' })}
        targeted
        availableModels={CLAUDE_FALLBACK_MODELS}
        defaultShowControls
      />,
    );
    expect(controlsHtml).toContain('card-drawer card-controls-drawer');
    expect(controlsHtml).toContain('meta-chip-danger');
    expect(controlsHtml).toContain('Bypass');
    expect(controlsHtml).toContain('Talking');

    const logsHtml = renderToStaticMarkup(
      <AgentCard
        agent={baseAgent()}
        targeted={false}
        availableModels={CLAUDE_FALLBACK_MODELS}
        defaultShowLogs
      />,
    );
    expect(logsHtml).toContain('card-drawer card-logs-drawer');
  });

  it('AgentCard for a stopped agent is read-only, with only Start again', () => {
    for (const agent of [
      baseAgent({ id: 'billing#2', status: 'stopped', lastResult: 'Done.' }),
      baseAgent({ status: 'error', error: 'Boom' }),
    ]) {
      const html = renderToStaticMarkup(
        <AgentCard
          agent={agent}
          targeted={false}
          availableModels={CLAUDE_FALLBACK_MODELS}
          defaultShowControls
        />,
      );
      expect(html).toContain('card stopped');
      expect(html).toContain('data-testid="restart-agent"');
      expect(html).toContain('Start again');
      expect(html).not.toContain('card-controls-drawer');
      expect(html).not.toContain('data-testid="toggle-controls"');
      expect(html).not.toContain('data-testid="target"');
      expect(html).not.toContain('data-testid="agent-mode"');
      expect(html).not.toContain('data-testid="stop-agent"');
    }
    const errored = renderToStaticMarkup(
      <AgentCard
        agent={baseAgent({ status: 'error', error: 'Boom' })}
        targeted={false}
        availableModels={CLAUDE_FALLBACK_MODELS}
      />,
    );
    expect(errored).toContain('data-testid="agent-error"');
    expect(errored).toContain('Boom');
  });

  it('Transcript disables the message box while talking to a stopped agent', () => {
    const html = renderToStaticMarkup(
      <Transcript
        entries={[]}
        busy={false}
        target="billing#2"
        targetedAgent={baseAgent({ id: 'billing#2', status: 'stopped' })}
        availableModels={CLAUDE_FALLBACK_MODELS}
        onSend={() => {}}
      />,
    );
    expect(html).toMatch(
      /<input[^>]*disabled=""[^>]*data-testid="composer-input"/,
    );
    expect(html).toContain('billing#2 has stopped.');
  });
});
