import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { CLAUDE_FALLBACK_MODELS } from '../shared/models';
import type { AgentView, ModelOption } from '../shared/types';
import { AgentCard } from './AgentCard';
import { Login } from './Login';
import { Settings } from './Settings';
import { Sidebar } from './Sidebar';
import { Transcript, threadLine } from './Transcript';

// The Claude models plus one with a fixed thinking budget (no effort).
const WITH_FIXED: ModelOption[] = [
  ...CLAUDE_FALLBACK_MODELS,
  { id: 'claude-fixed-1', name: 'Claude Fixed', efforts: [] },
];

const baseAgent = (overrides: Partial<AgentView> = {}): AgentView => ({
  id: overrides.id ?? overrides.project ?? 'billing',
  name: 'Whirly',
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
    expect(opusHtml).toMatch(
      /aria-selected="true" class="dropdown-option[^"]*" data-testid="agent-effort-option-xhigh"><span class="dropdown-option-label">Extra high/,
    );
    expect(opusHtml).toMatch(/data-testid="agent-effort" data-value="xhigh"/);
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
    expect(orchHtml).toContain('<span class="chat-target">Main boss</span>');
    expect(orchHtml).toContain('spoken');
    expect(orchHtml).toContain('Main boss is thinking…');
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
    expect(targetedHtml).toContain(
      '<span class="chat-target">Whirly · mini boss</span>',
    );
    expect(targetedHtml).toMatch(
      /class="pane-title">Whirly<span class="agent-role"> · mini boss<\/span>/,
    );
    expect(targetedHtml).toContain('Default (Sonnet)');
    expect(targetedHtml).toContain('Default (Low)');
    expect(targetedHtml).toContain('data-testid="chat-effort"');
    expect(targetedHtml).toMatch(
      /data-testid="chat-effort-option-xhigh"><span class="dropdown-option-label">Extra high<\/span>/,
    );
  });

  it('in Local mode, offers only the local model, with no Thinking', () => {
    // What the app sends in Local mode (state() in main.ts).
    const LOCAL_ONLY = [
      {
        id: 'ibm/granite-4.2-8b',
        name: 'Local · ibm/granite-4.2-8b',
        efforts: [],
      },
    ];
    const local = baseAgent({
      local: 'ibm/granite-4.2-8b',
      model: 'ibm/granite-4.2-8b',
    });
    const bar = renderToStaticMarkup(
      <Transcript
        entries={[]}
        busy={false}
        target="billing"
        targetedAgent={local}
        availableModels={LOCAL_ONLY}
        orchestratorModel="ibm/granite-4.2-8b"
        defaultAgentModel="ibm/granite-4.2-8b"
        onSend={() => {}}
      />,
    );
    const home = renderToStaticMarkup(
      <Transcript
        entries={[]}
        busy={false}
        availableModels={LOCAL_ONLY}
        orchestratorModel="ibm/granite-4.2-8b"
        onSend={() => {}}
      />,
    );
    const card = renderToStaticMarkup(
      <AgentCard
        agent={local}
        targeted={false}
        availableModels={LOCAL_ONLY}
        defaultModel="ibm/granite-4.2-8b"
        defaultShowControls
      />,
    );
    for (const [html, testId] of [
      [bar, 'chat-model'],
      [home, 'chat-model'],
      [card, 'agent-model'],
    ]) {
      expect(html).toContain(
        `data-testid="${testId}-option-ibm/granite-4.2-8b"`,
      );
      expect(html).toContain('Local · ibm/granite-4.2-8b');
      for (const claude of ['sonnet', 'opus', 'haiku'])
        expect(html).not.toContain(`data-testid="${testId}-option-${claude}"`);
      expect(html).not.toContain('data-testid="chat-effort"');
      expect(html).not.toContain('data-testid="agent-effort"');
    }
  });

  it("shows the agent's answer in its conversation, not just that it's done", () => {
    expect(
      threadLine({ time: 1, kind: 'result', text: 'Finished: pong' }),
    ).toEqual({ role: 'agent', text: 'pong' });
    const html = renderToStaticMarkup(
      <Transcript
        entries={[]}
        busy={false}
        target="billing"
        targetedAgent={baseAgent({
          id: 'billing',
          activity: [
            { time: 1, kind: 'you', text: 'Task: Say pong.' },
            { time: 2, kind: 'result', text: 'Finished: pong' },
          ],
        })}
        availableModels={CLAUDE_FALLBACK_MODELS}
        onSend={() => {}}
      />,
    );
    expect(html).toContain('data-testid="thread-agent"');
    expect(html).toContain('<p>pong</p>');
    expect(html).not.toContain('Done.');
  });

  it("shows why a message wasn't delivered in the picked project's conversation, not Home's", () => {
    const props = {
      busy: false,
      availableModels: CLAUDE_FALLBACK_MODELS,
      onSend: () => {},
    };
    const project = renderToStaticMarkup(
      <Transcript
        {...props}
        entries={[]}
        target="billing"
        notice="The agent limit is reached."
      />,
    );
    expect(project).toContain('data-testid="thread-notice"');
    expect(project).toContain('The agent limit is reached.');
    const home = renderToStaticMarkup(
      <Transcript
        {...props}
        entries={[]}
        notice="The agent limit is reached."
      />,
    );
    expect(home).not.toContain('thread-notice');
  });

  it('Settings shows the models, hides effort for fixed-effort models, and retains custom configured models', () => {
    const claudeHtml = renderToStaticMarkup(
      <Settings
        auth={{ status: 'signed-in', plan: 'Max' }}
        settings={{
          theme: 'system',
          uiScale: 1,
          speechToText: 'parakeet',
          maxAgents: 4,
          orchestratorModel: 'haiku',
          agentModel: 'claude-custom-1',
        }}
        globalMode="manual"
        availableModels={CLAUDE_FALLBACK_MODELS}
        voiceSetup={{ status: 'ready' }}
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
          theme: 'system',
          uiScale: 1,
          speechToText: 'parakeet',
          maxAgents: 4,
          orchestratorModel: 'opus',
          orchestratorEffort: 'xhigh',
          agentModel: 'sonnet',
          agentEffort: 'high',
        }}
        globalMode="manual"
        availableModels={WITH_FIXED}
        voiceSetup={{ status: 'ready' }}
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

  it('Login moves the window from around its card only on a Mac', () => {
    const auth = { status: 'signed-out' } as const;
    expect(renderToStaticMarkup(<Login auth={auth} blendedBar />)).toContain(
      'class="login-screen blended-bar"',
    );
    expect(renderToStaticMarkup(<Login auth={auth} />)).toContain(
      'class="login-screen"',
    );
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
        readOnly
        availableModels={CLAUDE_FALLBACK_MODELS}
        onSend={() => {}}
      />,
    );
    expect(html).toMatch(
      /<input[^>]*disabled=""[^>]*data-testid="composer-input"/,
    );
    expect(html).toContain('billing#2 has stopped.');
  });

  it("Transcript shows a picked agent's conversation, with approvals inline", () => {
    const html = renderToStaticMarkup(
      <Transcript
        entries={[{ time: 1, speaker: 'orchestrator', text: 'Home line' }]}
        busy={false}
        target="billing"
        targetedAgent={baseAgent({
          id: 'billing',
          status: 'working',
          activity: [
            { time: 1, text: 'Task: Fix the failing test', kind: 'you' },
            { time: 2, text: 'Looking at the tests.', kind: 'agent' },
            { time: 3, text: 'Bash: npm test', kind: 'tool' },
            { time: 4, text: 'Follow-up: also lint', kind: 'orchestrator' },
          ],
          approvals: [
            {
              id: 'a1',
              action: 'run npm',
              detail: 'Bash: npm install',
              full: 'npm install',
              time: 5,
            },
          ],
        })}
        availableModels={CLAUDE_FALLBACK_MODELS}
        onSend={() => {}}
      />,
    );
    expect(html).not.toContain('Home line');
    expect(html).toContain('Fix the failing test');
    expect(html).not.toContain('Task: ');
    expect(html).toContain('data-testid="thread-you"');
    expect(html).toContain('data-testid="thread-agent"');
    expect(html).toContain('data-testid="thread-tool"');
    expect(html).toContain('also lint');
    expect(html).toContain('data-testid="thread-approval"');
    expect(html).toContain('Wants to run npm');
    expect(html).toContain('Whirly is working');
  });

  it('Transcript has dictation and voice-mode icons next to Send, with a status line', () => {
    const voice = {
      voiceOn: false,
      dictating: true,
      status: 'Dictating: your words land in the box',
      onToggleVoice: () => {},
      onToggleDictation: () => {},
    };
    const html = renderToStaticMarkup(
      <Transcript
        entries={[]}
        busy={false}
        availableModels={CLAUDE_FALLBACK_MODELS}
        voice={voice}
        onSend={() => {}}
      />,
    );
    expect(html).toMatch(
      /aria-pressed="true"[^>]*data-testid="dictation-toggle"/,
    );
    expect(html).toMatch(/aria-pressed="false"[^>]*data-testid="voice-toggle"/);
    expect(html).toContain('Dictating: your words land in the box');
    expect(html).toContain('Listening…');
    // Home, with nothing picked.
    expect(html).toContain('Talk to the main boss here');
  });
});

describe('agent names in the window', () => {
  it('shows the made-up name on the card, next to its project', () => {
    const html = renderToStaticMarkup(
      <AgentCard
        agent={baseAgent({ id: 'billing#2', name: 'Sprout' })}
        targeted={false}
        availableModels={CLAUDE_FALLBACK_MODELS}
      />,
    );
    expect(html).toMatch(
      /data-testid="card-name">Sprout<span class="agent-role"> · mini boss</,
    );
    expect(html).toContain('billing');
  });

  it('lists agents by name under their project in the sidebar', () => {
    const html = renderToStaticMarkup(
      <Sidebar
        projects={[{ name: 'billing', path: '/dev/billing' }]}
        agents={[baseAgent({ id: 'billing', name: 'Whirly', task: 'Fix it' })]}
        onTarget={() => {}}
        showSettings={false}
        onToggleSettings={() => {}}
      />,
    );
    expect(html).toContain(
      '<span class="nav-agent-name">Whirly<span class="agent-role"> · mini boss</span></span>',
    );
    expect(html).toContain('<span class="nav-agent-task">Fix it</span>');
  });
});

describe('appearance settings', () => {
  it('offers System / Light / Dark and the UI sizes, with the saved ones picked', () => {
    const html = renderToStaticMarkup(
      <Settings
        auth={{ status: 'signed-in' }}
        settings={{
          maxAgents: 4,
          theme: 'dark',
          uiScale: 1.1,
          speechToText: 'parakeet',
          orchestratorModel: 'haiku',
        }}
        globalMode="manual"
        availableModels={CLAUDE_FALLBACK_MODELS}
        voiceSetup={{ status: 'ready' }}
      />,
    );
    expect(html).toContain('role="radiogroup" aria-label="Theme"');
    expect(html).toMatch(
      /role="radio" aria-checked="true" tabindex="0" class="segmented-option active" data-testid="theme-dark">Dark</,
    );
    expect(html).toMatch(/data-testid="theme-system">System</);
    expect(html).toMatch(
      /aria-checked="true"[^>]*data-testid="ui-scale-1.1">110%</,
    );
    for (const size of ['90%', '100%', '125%'])
      expect(html).toContain(`>${size}<`);
  });

  it('offers Parakeet / Whisper for speech recognition, with the saved one picked', () => {
    const html = renderToStaticMarkup(
      <Settings
        auth={{ status: 'signed-in' }}
        settings={{
          maxAgents: 4,
          theme: 'system',
          uiScale: 1,
          speechToText: 'whisper',
          orchestratorModel: 'haiku',
        }}
        globalMode="manual"
        availableModels={CLAUDE_FALLBACK_MODELS}
        voiceSetup={{ status: 'ready' }}
      />,
    );
    expect(html).toContain('role="radiogroup" aria-label="Speech recognition"');
    expect(html).toMatch(
      /aria-checked="true"[^>]*data-testid="speech-to-text-whisper">Whisper</,
    );
    expect(html).toMatch(
      /aria-checked="false"[^>]*data-testid="speech-to-text-parakeet">Parakeet</,
    );
  });
});

describe('the default mode setting', () => {
  it('says it is the mode new agents and their helpers start in', () => {
    const html = renderToStaticMarkup(
      <Settings
        auth={{ status: 'signed-in' }}
        settings={{
          maxAgents: 4,
          theme: 'system',
          uiScale: 1,
          speechToText: 'parakeet',
          orchestratorModel: 'haiku',
        }}
        globalMode="auto"
        availableModels={CLAUDE_FALLBACK_MODELS}
        voiceSetup={{ status: 'ready' }}
      />,
    );
    expect(html).toContain(
      '<span class="setting-name">Default mode for new agents</span>',
    );
    expect(html).toContain('data-testid="global-mode"');
    expect(html).toContain(
      'New agents and their helpers start in it unless their project sets one.',
    );
    expect(html).not.toContain('Global mode');
  });
});

describe('Settings, Local models', () => {
  const html = (localExtras?: { web: boolean }) =>
    renderToStaticMarkup(
      <Settings
        auth={{ status: 'signed-in' }}
        settings={{
          maxAgents: 4,
          theme: 'system',
          uiScale: 1,
          speechToText: 'parakeet',
          ...(localExtras
            ? {
                localExtras: {
                  web: localExtras.web,
                  helpers: false,
                  claudeMd: false,
                  skills: false,
                  plugins: false,
                  browser: false,
                },
              }
            : {}),
        }}
        globalMode="manual"
        availableModels={CLAUDE_FALLBACK_MODELS}
        voiceSetup={{ status: 'ready' }}
      />,
    );

  it('has one switch per extra, all off by default, with the base size', () => {
    const out = html();
    expect(out).toContain('Local models');
    expect(out).toContain('about 5k tokens (Claude mode: about 14k)');
    for (const key of ['web', 'helpers', 'claudeMd', 'skills', 'plugins'])
      expect(out).toMatch(
        new RegExp(
          `role="switch" aria-checked="false"[^>]*data-testid="local-extra-${key}"`,
        ),
      );
    expect(out).toContain('+0.3k tokens');
    expect(out).toContain('varies');
  });

  it('shows a saved extra as on', () => {
    expect(html({ web: true })).toMatch(
      /role="switch" aria-checked="true"[^>]*data-testid="local-extra-web"/,
    );
  });
});
