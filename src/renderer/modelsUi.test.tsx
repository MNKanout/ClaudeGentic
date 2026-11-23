import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  ANTIGRAVITY_FALLBACK_MODELS,
  CLAUDE_FALLBACK_MODELS,
} from '../shared/models';
import type { AgentView, ModelOption } from '../shared/types';
import { AgentCard } from './AgentCard';
import { Settings } from './Settings';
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
  id: 'billing',
  project: 'billing',
  task: 'Fix the failing test',
  status: 'working',
  startedAt: 1000,
  activity: [],
  mode: 'manual',
  modeSource: 'global',
  defaultMode: 'manual',
  approvals: [],
  ...overrides,
});

describe('renderer model and effort UI', () => {
  it('AgentCard hides effort dropdown for fixed-effort models and shows it for effort-capable models', () => {
    const haikuHtml = renderToStaticMarkup(
      <AgentCard
        agent={baseAgent({ model: 'haiku' })}
        targeted={false}
        availableModels={CLAUDE_FALLBACK_MODELS}
      />,
    );
    expect(haikuHtml).toContain('data-testid="agent-model"');
    expect(haikuHtml).not.toContain('data-testid="agent-effort"');

    const opusHtml = renderToStaticMarkup(
      <AgentCard
        agent={baseAgent({ model: 'opus', effort: 'xhigh' })}
        targeted={false}
        availableModels={CLAUDE_FALLBACK_MODELS}
        defaultModel="sonnet"
        defaultEffort="medium"
      />,
    );
    expect(opusHtml).toContain('data-testid="agent-effort"');
    expect(opusHtml).toContain('Default (Sonnet)');
    expect(opusHtml).toContain('Default (Medium)');
    expect(opusHtml).toContain('<option value="xhigh" selected="">Extra high');

    // Fixed-budget Antigravity model hides effort dropdown too.
    const fixedAgyHtml = renderToStaticMarkup(
      <AgentCard
        agent={baseAgent({ model: 'gemini-pro-orchestrator-neon' })}
        targeted={false}
        availableModels={AGY_WITH_FIXED}
      />,
    );
    expect(fixedAgyHtml).not.toContain('data-testid="agent-effort"');
  });

  it('Transcript switches chat model/effort bar between Orchestrator and targeted Agent', () => {
    const orchHtml = renderToStaticMarkup(
      <Transcript
        entries={[]}
        busy={false}
        availableModels={CLAUDE_FALLBACK_MODELS}
        orchestratorModel="haiku"
        onSend={() => {}}
      />,
    );
    expect(orchHtml).toContain('Orchestrator');
    expect(orchHtml).toContain('data-testid="chat-model"');
    expect(orchHtml).not.toContain('data-testid="chat-effort"');

    const targetedHtml = renderToStaticMarkup(
      <Transcript
        entries={[]}
        busy={false}
        target="billing"
        targetedAgent={baseAgent({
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
    expect(targetedHtml).toContain('Agent: billing');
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
      />,
    );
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
});
