import {
  type CSSProperties,
  Suspense,
  lazy,
  useCallback,
  useEffect,
  useRef,
  useState,
} from 'react';
import type { AgentStatus, AgentView, AppState } from '../shared/types';
import { AgentCard } from './AgentCard';
import { FlowView, agentForTarget } from './FlowView';
import { BrowserPanel } from './BrowserPanel';
import { Login } from './Login';
import { VoiceSetup } from './VoiceSetup';
import { Segmented } from './Segmented';
import PluginsPage from './PluginsView';
import { ProjectTiles } from './ProjectsView';
import { Settings } from './Settings';
import { Sidebar } from './Sidebar';
import { Transcript } from './Transcript';
import { cueFor, playCue } from './cues';
import { voiceShortcut } from './shortcuts';
import { PanelLeftIcon, PanelRightIcon, SparkleIcon } from './icons';
import { PanelResizer, usePanelWidth, useWindowWidth } from './PanelResizer';
import { dragMax, shownWidths } from './panelWidths';
import { usePersistentFlag } from './usePersistentFlag';
import { type MicStatus, VoiceClient } from './voiceClient';

// The code view brings Monaco, which is big: it loads the first time a
// project's code is shown, not at startup.
const CodeView = lazy(() => import('./CodeView'));

const EMPTY: AppState = {
  auth: { status: 'checking' },
  projects: [],
  agents: [],
  transcript: [],
  orchestratorBusy: false,
  voice: { status: 'stopped' },
  voiceSetup: { status: 'checking' },
  voiceSetupDeclined: false,
  voiceOn: false,
  dictating: false,
  globalMode: 'manual',
  backend: 'claude',
  availableModels: [],
  settings: {
    maxAgents: 4,
    theme: 'system',
    uiScale: 1,
    speechToText: 'parakeet',
  },
};

const MIC_LABEL: Record<MicStatus, string> = {
  off: 'Voice off',
  connecting: 'Starting…',
  listening: 'Listening',
  'hearing-you': 'Hearing you',
  speaking: 'Speaking',
  error: 'Voice error',
};

const STATUS_RANK: Record<AgentStatus, number> = {
  working: 0,
  starting: 1,
  idle: 2,
  error: 3,
  stopped: 4,
};

function sortAgents(agents: AgentView[]): AgentView[] {
  return [...agents].sort((a, b) => {
    const aApproval = a.approvals.length > 0 ? 0 : 1;
    const bApproval = b.approvals.length > 0 ? 0 : 1;
    if (aApproval !== bApproval) return aApproval - bApproval;
    const rankDiff = STATUS_RANK[a.status] - STATUS_RANK[b.status];
    if (rankDiff !== 0) return rankDiff;
    return b.startedAt - a.startedAt;
  });
}

type View = 'projects' | 'agents' | 'browser';

// The meters' readings: the context of whom the chat talks to (the main
// boss at Home), and the plan's limits.
function usageFor(state: AppState) {
  const agent = agentForTarget(state.agents, state.target);
  return {
    context: state.target ? agent?.contextPercent : state.homeContext,
    contextOf: state.target ? (agent?.name ?? 'the agent') : 'the main boss',
    ...(state.planUsage ? { plan: state.planUsage } : {}),
  };
}

export function App() {
  const [state, setState] = useState<AppState>(EMPTY);
  const [mic, setMic] = useState<{ status: MicStatus; detail?: string }>({
    status: 'off',
  });
  const [showSettings, setShowSettings] = useState(false);
  // The Plugins view (picked in the sidebar) in the middle of the window.
  const [pluginsOpen, setPluginsOpen] = useState(false);
  // The side panels folded away, to give the middle the whole window.
  // Cmd+B and Cmd+Alt+B, as in VS Code.
  const [sidebarFolded, setSidebarFolded] =
    usePersistentFlag('vo-fold-sidebar');
  const [chatFolded, setChatFolded] = usePersistentFlag('vo-fold-chat');
  // The side panels' widths, dragged by the lines between the panels. A
  // folded panel keeps its width for when it unfolds.
  const windowWidth = useWindowWidth();
  const [sidebarWidth, setSidebarWidth] = usePanelWidth(
    'vo-width-sidebar',
    'sidebar',
  );
  const [chatWidth, setChatWidth] = usePanelWidth('vo-width-chat', 'chat');
  // The Agents view as cards, instead of the Flow (who works for whom).
  const [cardsOn, setCardsOn] = usePersistentFlag('vo-agents-cards');
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey) || event.code !== 'KeyB') return;
      event.preventDefault();
      if (event.altKey) setChatFolded((v) => !v);
      else setSidebarFolded((v) => !v);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [setSidebarFolded, setChatFolded]);
  // Projects (your projects and their code) or Agents (every agent and what
  // it's doing). Remembered in this window only; it's a view preference.
  const [view, setView] = useState<View>(() => {
    try {
      const saved = localStorage.getItem('vo-view');
      return saved === 'agents' || saved === 'browser' ? saved : 'projects';
    } catch {
      return 'projects';
    }
  });
  const pickView = (next: View) => {
    setView(next);
    try {
      localStorage.setItem('vo-view', next);
    } catch {
      // Not remembered; fine.
    }
  };
  const voice = useRef<VoiceClient>(undefined);
  // Stable, so the waveform keeps running across re-renders.
  const micLevel = useCallback(() => voice.current?.micLevel() ?? 0, []);
  // Voice mode only: the mic muted without ending voice mode. Unmuted
  // whenever voice mode ends, so it always starts out listening.
  const [muted, setMuted] = useState(false);
  useEffect(() => {
    if (!state.voiceOn) setMuted(false);
  }, [state.voiceOn]);
  useEffect(() => {
    voice.current?.setMuted(muted);
  }, [muted]);
  // Cmd+Shift+V: voice mode on or off. Cmd+Shift+M: mute or unmute (voice
  // mode only; there is nothing to mute without it).
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const shortcut = voiceShortcut(event);
      if (!shortcut || event.repeat) return;
      event.preventDefault();
      if (shortcut === 'voice') window.api.setVoice(!state.voiceOn);
      else if (state.voiceOn) setMuted((m) => !m);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [state.voiceOn]);

  useEffect(() => {
    void window.api.getState().then(setState);
    return window.api.onState(setState);
  }, []);

  // A request waits for your answer: a soft bell instead of words, with
  // voice on or off (main sends at most one every few seconds).
  useEffect(() => window.api.onRequestChime(() => playCue('request')), []);

  // An agent opened or moved the browser's page: show it, unless Settings or
  // Plugins is open (the user is busy there). Read through a ref so the
  // listener is set once.
  const middleTaken = useRef(false);
  middleTaken.current = showSettings || pluginsOpen;
  useEffect(
    () =>
      window.api.onBrowserReveal(() => {
        if (!middleTaken.current) setView('browser');
      }),
    [],
  );

  useEffect(() => {
    voice.current ??= new VoiceClient(
      { onStatus: (status, detail) => setMic({ status, detail }) },
      window.api.testMode,
    );
  }, []);

  // (Re)connect whenever the voice process becomes ready on a new port.
  const port = state.voice.status === 'ready' ? state.voice.port : undefined;
  useEffect(() => {
    if (!port) return;
    void window.api.getVoiceConnectInfo().then((info) => {
      if (info) void voice.current?.connect(info);
    });
    return () => void voice.current?.disconnect();
  }, [port]);

  // The microphone is open: voice mode or dictation can hear you now. A
  // sound plays as it opens and closes.
  const recording =
    (state.voiceOn || state.dictating) &&
    !(state.voiceOn && muted) &&
    state.voice.status === 'ready' &&
    (mic.status === 'listening' ||
      mic.status === 'hearing-you' ||
      mic.status === 'speaking');
  const wasRecording = useRef(recording);
  useEffect(() => {
    const cue = cueFor(wasRecording.current, recording);
    wasRecording.current = recording;
    if (cue) playCue(cue);
  }, [recording]);

  // A short status for the chat box while voice mode or dictation is on.
  const voiceText =
    state.voice.status === 'ready'
      ? MIC_LABEL[mic.status]
      : state.voice.status === 'error'
        ? 'Voice unavailable'
        : state.voice.status === 'starting'
          ? 'Starting voice…'
          : 'Voice off';

  // Who the chat box talks to: an agent, a project (its latest running
  // agent, if any), or Home.
  const target = state.target;
  const targetAgentId = target && 'agent' in target ? target.agent : undefined;
  const targetProject =
    target && 'project' in target
      ? target.project
      : state.agents.find((a) => a.id === targetAgentId)?.project;
  // The conversation the chat pane shows: the picked agent's, or the picked
  // project's latest agent (running first). A stopped agent picked on its
  // own is read-only; a project can always start a new one. The Flow shows
  // the card of this same agent.
  const projectAgents = state.agents.filter((a) => a.project === targetProject);
  const isLive = (a: AgentView) =>
    a.status !== 'stopped' && a.status !== 'error';
  const targetedAgent = agentForTarget(state.agents, target);
  const threadReadOnly =
    !!targetAgentId && !!targetedAgent && !isLive(targetedAgent);
  const targetLabel = targetAgentId ?? targetProject;

  if (state.auth.status !== 'signed-in' && !window.api.testMode) {
    return <Login auth={state.auth} blendedBar={state.blendedBar === true} />;
  }

  // Right after sign-in: the voice models aren't on this Mac yet, and the user
  // hasn't said "Not now". A download in progress, or one that failed, is
  // shown whoever started it. Never in automated tests (unless one asks).
  const setup = state.voiceSetup;
  if (
    (!window.api.testMode || window.api.testVoiceSetup) &&
    (setup.status === 'running' ||
      setup.status === 'error' ||
      (setup.status === 'needed' && !state.voiceSetupDeclined))
  ) {
    return <VoiceSetup setup={setup} blendedBar={state.blendedBar === true} />;
  }

  // Projects view with a project picked: its code and changes.
  const targetProjectInfo = state.projects.find(
    (p) => p.name === targetProject,
  );
  const codeProject =
    view === 'projects' && !!targetProjectInfo && !targetProjectInfo.missing;
  const showCode = codeProject && !showSettings;
  // The browser is a native view drawn over everything, so it is only
  // mounted (and shown) when nothing else takes the middle.
  const showBrowser = view === 'browser' && !pluginsOpen && !showSettings;

  const filteredAgents = targetProject
    ? state.agents.filter((a) => a.project === targetProject)
    : state.agents;
  const visibleAgents = sortAgents(filteredAgents);
  const activeCount = visibleAgents.filter(
    (a) => a.status === 'working' || a.status === 'starting',
  ).length;

  const summaryText =
    visibleAgents.length === 0
      ? 'No active mini bosses'
      : activeCount > 0
        ? `${activeCount} active mini boss${activeCount === 1 ? '' : 'es'}${
            visibleAgents.length > activeCount
              ? ` · ${visibleAgents.length} total`
              : ''
          }`
        : `${visibleAgents.length} mini boss${visibleAgents.length === 1 ? '' : 'es'} · idle`;

  const panelState = {
    sidebar: sidebarWidth,
    chat: chatWidth,
    sidebarFolded,
    chatFolded,
    windowWidth,
  };
  const shown = shownWidths(panelState);
  // Folded panels are 0 here too, so these never undo the folding.
  const panelWidths = {
    '--sidebar-w': `${shown.sidebar}px`,
    '--chat-w': `${shown.chat}px`,
  } as CSSProperties;

  return (
    <div
      className={`layout${sidebarFolded ? ' sidebar-folded' : ''}${chatFolded ? ' chat-folded' : ''}${
        state.blendedBar ? ' blended-bar' : ''
      }${state.fullScreen ? ' full-screen' : ''}`}
      // The room kept for the window buttons is in the window's own points,
      // so it shrinks as the UI size grows (see index.css). The panels'
      // widths come from the drag lines between them.
      style={
        {
          ...panelWidths,
          '--ui-scale': state.settings.uiScale,
        } as CSSProperties
      }
    >
      <Sidebar
        collapsed={sidebarFolded}
        backend={state.backend}
        localModel={state.localModel}
        projects={state.projects}
        agents={state.agents}
        target={state.target}
        onTarget={(next) => {
          setPluginsOpen(false);
          window.api.setTarget(next);
        }}
        showSettings={showSettings}
        onToggleSettings={() => setShowSettings((v) => !v)}
        pluginsOpen={pluginsOpen}
        onOpenPlugins={() => {
          setPluginsOpen(true);
          setShowSettings(false);
        }}
        usage={usageFor(state)}
      />
      {!sidebarFolded && (
        <PanelResizer
          panel="sidebar"
          label="Resize the sidebar"
          width={shown.sidebar}
          max={dragMax('sidebar', panelState)}
          onResize={setSidebarWidth}
          onReset={() => setSidebarWidth(undefined, true)}
        />
      )}

      <main className="workspace">
        <header className="workspace-header top-bar">
          <button
            type="button"
            className="panel-toggle"
            onClick={() => setSidebarFolded((v) => !v)}
            aria-pressed={!sidebarFolded}
            aria-label={sidebarFolded ? 'Show the sidebar' : 'Hide the sidebar'}
            title={`${sidebarFolded ? 'Show' : 'Hide'} the sidebar (⌘B)`}
            data-testid="toggle-sidebar"
          >
            <PanelLeftIcon size={16} />
          </button>
          <div className="workspace-heading">
            <h1 className="workspace-title">
              {pluginsOpen ? 'Plugins' : (targetProject ?? 'Home')}
            </h1>
            <p className="workspace-subtitle">
              {pluginsOpen
                ? 'What’s installed in your Claude Code'
                : summaryText}
            </p>
          </div>
          {!pluginsOpen && (
            <div className="view-switch" role="tablist" aria-label="View">
              {(['projects', 'agents', 'browser'] as const).map((v) => (
                <button
                  key={v}
                  type="button"
                  role="tab"
                  aria-selected={view === v}
                  className={`view-switch-btn${view === v ? ' active' : ''}`}
                  onClick={() => pickView(v)}
                  data-testid={`view-${v}`}
                >
                  {v === 'projects'
                    ? 'Projects'
                    : v === 'agents'
                      ? 'Agents'
                      : 'Browser'}
                </button>
              ))}
            </div>
          )}
          <button
            type="button"
            className="panel-toggle"
            onClick={() => setChatFolded((v) => !v)}
            aria-pressed={!chatFolded}
            aria-label={chatFolded ? 'Show the chat' : 'Hide the chat'}
            title={`${chatFolded ? 'Show' : 'Hide'} the chat (⌥⌘B)`}
            data-testid="toggle-chat"
          >
            <PanelRightIcon size={16} />
          </button>
        </header>

        <div
          className={`workspace-body${
            (pluginsOpen || showCode || showBrowser) && !showSettings
              ? ' workspace-body--code'
              : ''
          }`}
        >
          {showSettings && (
            <Settings
              auth={state.auth}
              settings={state.settings}
              globalMode={state.globalMode}
              availableModels={state.availableModels}
              voiceSetup={state.voiceSetup}
              onClose={() => setShowSettings(false)}
            />
          )}

          {state.configError && (
            <p className="banner banner-error" data-testid="config-error">
              Config: {state.configError}
            </p>
          )}
          {state.voice.status === 'error' && state.voice.text && (
            <p className="banner banner-error" data-testid="voice-error">
              {state.voice.text}
            </p>
          )}
          {state.voice.status === 'starting' && state.voice.text && (
            <p className="banner banner-info" data-testid="voice-starting">
              {state.voice.text}
            </p>
          )}
          {state.voice.status === 'ready' &&
            mic.status === 'error' &&
            mic.detail && <p className="banner banner-error">{mic.detail}</p>}

          {view === 'agents' && !pluginsOpen && !showSettings && (
            <div className="agents-toolbar">
              <Segmented
                label="Show agents as"
                options={[
                  { value: 'flow', label: 'Flow' },
                  { value: 'cards', label: 'Cards' },
                ]}
                value={cardsOn ? 'cards' : 'flow'}
                onChange={(v) => setCardsOn(v === 'cards')}
                testId="agents-as"
              />
            </div>
          )}
          {pluginsOpen ? (
            showSettings ? null : (
              <PluginsPage />
            )
          ) : view === 'browser' ? (
            showBrowser ? (
              <BrowserPanel browser={state.browser} />
            ) : null
          ) : codeProject && showSettings ? null : showCode && targetProject ? (
            <Suspense fallback={<p className="code-empty">Loading…</p>}>
              <CodeView
                project={targetProject}
                busy={projectAgents.some(
                  (a) => a.status === 'working' || a.status === 'starting',
                )}
              />
            </Suspense>
          ) : view === 'projects' && !targetProject ? (
            <ProjectTiles
              projects={state.projects}
              agents={state.agents}
              onPick={(name) => window.api.setTarget({ project: name })}
            />
          ) : view === 'agents' && !cardsOn ? (
            showSettings ? null : (
              <FlowView
                agents={state.agents}
                projects={state.projects}
                orchestratorBusy={state.orchestratorBusy}
                orchestratorTurn={state.orchestratorTurn}
                target={state.target}
                onTarget={(next) => window.api.setTarget(next)}
                availableModels={state.availableModels}
                defaultModel={state.settings.agentModel}
                defaultEffort={state.settings.agentEffort}
              />
            )
          ) : visibleAgents.length === 0 ? (
            <div className="empty-state">
              <span className="empty-state-icon" aria-hidden="true">
                <SparkleIcon size={20} />
              </span>
              <h2>
                {targetProject
                  ? `No agents in ${targetProject} yet`
                  : state.projects.length
                    ? 'No agents running yet'
                    : 'Add your first project'}
              </h2>
              <p>
                {targetProject
                  ? `Say what to do in the chat, and an agent starts in ${targetProject}.`
                  : state.projects.length
                    ? 'Pick a project on the left and say what to do, or ask here at Home, for example “Start an agent in billing to fix the failing test”.'
                    : 'Use + next to Projects to add a folder. Agents can only work inside the projects you add.'}
              </p>
            </div>
          ) : (
            <div className="grid">
              {visibleAgents.map((agent) => (
                <AgentCard
                  key={agent.id}
                  agent={agent}
                  targeted={targetAgentId === agent.id}
                  availableModels={state.availableModels}
                  defaultModel={state.settings.agentModel}
                  defaultEffort={state.settings.agentEffort}
                />
              ))}
            </div>
          )}
        </div>
      </main>

      {!chatFolded && (
        <PanelResizer
          panel="chat"
          label="Resize the chat"
          width={shown.chat}
          max={dragMax('chat', panelState)}
          onResize={setChatWidth}
          onReset={() => setChatWidth(undefined, true)}
        />
      )}
      <Transcript
        folded={chatFolded}
        entries={state.transcript}
        busy={state.orchestratorBusy}
        target={targetLabel}
        targetedAgent={targetedAgent}
        readOnly={threadReadOnly}
        notice={state.targetNotice}
        voice={{
          voiceOn: state.voiceOn,
          dictating: state.dictating,
          status:
            state.voiceOn || state.dictating
              ? state.dictating && state.voice.status === 'ready'
                ? 'Dictating: your words land in the box'
                : state.voiceOn && muted
                  ? "Muted: the app can't hear you"
                  : voiceText
              : undefined,
          onToggleVoice: () => window.api.setVoice(!state.voiceOn),
          onToggleDictation: () => window.api.setDictation(!state.dictating),
          muted: state.voiceOn && muted,
          onToggleMute: () => setMuted((m) => !m),
          recording,
          level: micLevel,
        }}
        availableModels={state.availableModels}
        orchestratorModel={state.orchestratorModel}
        orchestratorEffort={state.orchestratorEffort}
        defaultAgentModel={state.settings.agentModel}
        defaultAgentEffort={state.settings.agentEffort}
        commands={state.commands}
        onSend={(text) => window.api.send(text)}
        onCommand={(name, args) => window.api.runCommand(name, args)}
        onClearTarget={() => window.api.setTarget(undefined)}
      />
    </div>
  );
}
