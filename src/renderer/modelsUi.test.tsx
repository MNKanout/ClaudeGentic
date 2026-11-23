import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  ANTIGRAVITY_FALLBACK_MODELS,
  CLAUDE_FALLBACK_MODELS,
} from '../shared/models';
import type { AgentView, ModelOption } from '../shared/types';
import { AgentCard } from './AgentCard';
import { Login } from './Login';
import { Settings } from './Settings';
import { Sidebar, allProjectNames } from './Sidebar';
import { Transcript } from './Transcript';

const AGY_WITH_FIXED: ModelOption[] = [
  ...ANTIGRAVITY_FALLBACK_MODELS,
  {
    id: 'gemini-pro-orchestrator-neon',
    name: 'Gemini Pro Orchestrator Neon',
    efforts: [],
  },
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

  it('AgentCard expanded Controls drawer handles Claude/Antigravity effort hiding and Stop button', () => {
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

    // Fixed-budget Antigravity model hides effort dropdown too.
    const fixedAgyHtml = renderToStaticMarkup(
      <AgentCard
        agent={baseAgent({ model: 'gemini-pro-orchestrator-neon' })}
        targeted={false}
        availableModels={AGY_WITH_FIXED}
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

  it('Sidebar renders All Projects, project rows, active counts, approval badges, and footer', () => {
    const html = renderToStaticMarkup(
      <Sidebar
        auth={{ status: 'signed-in', provider: 'antigravity', plan: 'Pro' }}
        projects={['billing', 'frontend']}
        agents={[
          baseAgent({ id: 'billing', project: 'billing', status: 'working' }),
          baseAgent({
            id: 'billing#2',
            project: 'billing',
            status: 'starting',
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
            id: 'workspace-root',
            project: 'dev (whole workspace)',
            status: 'idle',
          }),
        ]}
        selectedProject="billing"
        onSelectProject={() => {}}
        workspace="/Users/me/dev"
        showSettings={false}
        onToggleSettings={() => {}}
      />,
    );

    expect(html).toContain('Voice Orchestrator');
    expect(html).toContain('Google Antigravity');
    expect(html).toContain('Pro');
    expect(html).toContain('data-testid="nav-all-projects"');
    expect(html).toContain('data-testid="nav-project-billing"');
    expect(html).toContain('data-testid="nav-project-frontend"');
    expect(html).toContain('data-testid="nav-project-dev (whole workspace)"');
    expect(html).toContain('aria-current="page"');
    expect(html).toContain('Pending approval');
    expect(html).toContain('2 active');
    expect(html).toContain('/Users/me/dev');
    expect(html).toContain('data-testid="settings-toggle"');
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
          model: 'gemini-4-neon',
          effort: 'high',
        })}
        availableModels={AGY_WITH_FIXED}
        orchestratorModel="gemini-3.8-flash"
        defaultAgentModel="gemini-4-argon"
        defaultAgentEffort="low"
        onSend={() => {}}
      />,
    );
    expect(targetedHtml).toContain('data-testid="target-bar"');
    expect(targetedHtml).toContain('data-testid="clear-target"');
    expect(targetedHtml).toContain('Agent: billing#2');
    expect(targetedHtml).toContain('Default (Gemini 4 Argon)');
    expect(targetedHtml).toContain('Default (Low)');
    expect(targetedHtml).toContain('data-testid="chat-effort"');
    expect(targetedHtml).toContain('<option value="xhigh">Extra high</option>');
  });

  it('Settings shows active provider models, hides effort for fixed-effort models, and retains custom configured models', () => {
    const claudeHtml = renderToStaticMarkup(
      <Settings
        auth={{ status: 'signed-in', provider: 'claude', plan: 'Max' }}
        settings={{
          maxAgents: 4,
          workspace: '/dev',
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

    const agyHtml = renderToStaticMarkup(
      <Settings
        auth={{ status: 'signed-in', provider: 'antigravity', plan: 'Pro' }}
        settings={{
          maxAgents: 4,
          workspace: '/dev',
          orchestratorModel: 'gemini-4-neon',
          orchestratorEffort: 'xhigh',
          agentModel: 'gemini-4-argon',
          agentEffort: 'high',
        }}
        globalMode="manual"
        availableModels={AGY_WITH_FIXED}
      />,
    );
    expect(agyHtml).toContain('data-testid="orchestrator-effort"');
    expect(agyHtml).toContain('data-testid="default-agent-effort"');
    expect(agyHtml).toContain('Google (Antigravity)');
  });

  it('Login renders provider choices and auth status messages', () => {
    const signingIn = renderToStaticMarkup(
      <Login
        auth={{
          status: 'signing-in',
          provider: 'claude',
          error: 'Browser timed out',
        }}
      />,
    );
    expect(signingIn).toContain('data-testid="login-screen"');
    expect(signingIn).toContain('data-testid="sign-in-claude"');
    expect(signingIn).toContain('data-testid="sign-in-antigravity"');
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

  it('Sidebar allProjectNames combines workspace folders with agent projects and omits missing projects after workspace change', () => {
    expect(
      allProjectNames(
        ['api', 'web'],
        [
          baseAgent({ id: 'api', project: 'api' }),
          baseAgent({ id: 'legacy', project: 'legacy' }),
        ],
      ),
    ).toEqual(['api', 'web', 'legacy']);

    expect(allProjectNames(['api', 'web'], [])).toEqual(['api', 'web']);
  });
});
