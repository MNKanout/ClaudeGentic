import { useEffect, useRef, useState } from 'react';
import type { AgentStatus, AgentView, AppState } from '../shared/types';
import { AgentCard } from './AgentCard';
import { Login } from './Login';
import { Settings } from './Settings';
import { Sidebar, allProjectNames } from './Sidebar';
import { Transcript } from './Transcript';
import { MicIcon, MicOffIcon, PlusIcon, SparkleIcon } from './icons';
import { type MicStatus, VoiceClient } from './voiceClient';

const EMPTY: AppState = {
  auth: { status: 'checking' },
  projects: [],
  agents: [],
  transcript: [],
  orchestratorBusy: false,
  voice: { status: 'stopped' },
  voiceOn: false,
  globalMode: 'manual',
  availableModels: [],
  settings: { maxAgents: 4, workspace: '' },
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

export function App() {
  const [state, setState] = useState<AppState>(EMPTY);
  const [mic, setMic] = useState<{ status: MicStatus; detail?: string }>({
    status: 'off',
  });
  const [muted, setMuted] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  const [selectedProject, setSelectedProject] = useState<string | null>(null);
  const [taskDraft, setTaskDraft] = useState('');
  const [taskProject, setTaskProject] = useState('');
  const voice = useRef<VoiceClient>(undefined);

  useEffect(() => {
    void window.api.getState().then(setState);
    return window.api.onState(setState);
  }, []);

  useEffect(() => {
    voice.current ??= new VoiceClient(
      { onStatus: (status, detail) => setMic({ status, detail }) },
      window.api.testMode,
    );
  }, []);

  // Reset mute whenever voice is turned off so turning it back on starts live.
  useEffect(() => {
    if (!state.voiceOn) {
      setMuted(false);
      voice.current?.setMuted(false);
    }
  }, [state.voiceOn]);

  // (Re)connect whenever the voice process becomes ready on a new port.
  const port = state.voice.status === 'ready' ? state.voice.port : undefined;
  useEffect(() => {
    if (!port) return;
    void window.api.getVoiceConnectInfo().then((info) => {
      if (info) void voice.current?.connect(info);
    });
    return () => void voice.current?.disconnect();
  }, [port]);

  const toggleMute = () => {
    const next = !muted;
    setMuted(next);
    voice.current?.setMuted(next);
  };

  const voiceText =
    state.voiceOn && muted
      ? 'Muted'
      : state.voice.status === 'ready'
        ? MIC_LABEL[mic.status]
        : state.voice.status === 'error'
          ? 'Voice unavailable'
          : state.voice.status === 'starting'
            ? 'Starting…'
            : 'Voice off';
  const voiceClass =
    state.voiceOn && muted
      ? 'muted'
      : state.voice.status === 'ready'
        ? mic.status
        : state.voice.status === 'error'
          ? 'error'
          : state.voice.status === 'starting'
            ? 'connecting'
            : 'off';
  const voiceDetail =
    state.voice.status === 'ready' ? mic.detail : state.voice.text;

  const targetedAgent = state.target
    ? state.agents.find(
        (a) => a.id === state.target || a.project === state.target,
      )
    : undefined;

  if (state.auth.status !== 'signed-in' && !window.api.testMode) {
    return <Login auth={state.auth} />;
  }

  const allProjects = allProjectNames(state.projects, state.agents);
  const effectiveProject =
    selectedProject && allProjects.includes(selectedProject)
      ? selectedProject
      : null;

  const filteredAgents = effectiveProject
    ? state.agents.filter((a) => a.project === effectiveProject)
    : state.agents;
  const visibleAgents = sortAgents(filteredAgents);
  const activeCount = visibleAgents.filter(
    (a) => a.status === 'working' || a.status === 'starting',
  ).length;

  const summaryText =
    visibleAgents.length === 0
      ? 'No active subagents'
      : activeCount > 0
        ? `${activeCount} active subagent${activeCount === 1 ? '' : 's'}${
            visibleAgents.length > activeCount
              ? ` · ${visibleAgents.length} total`
              : ''
          }`
        : `${visibleAgents.length} subagent${visibleAgents.length === 1 ? '' : 's'} · idle`;

  const scopedTaskProject =
    effectiveProject && state.projects.includes(effectiveProject)
      ? effectiveProject
      : !effectiveProject
        ? taskProject && state.projects.includes(taskProject)
          ? taskProject
          : (state.projects[0] ?? '')
        : '';

  const submitNewTask = (event: React.FormEvent) => {
    event.preventDefault();
    const task = taskDraft.trim();
    if (!scopedTaskProject || !task) return;
    window.api.startTask(scopedTaskProject, task);
    setTaskDraft('');
  };

  return (
    <div className="layout">
      <Sidebar
        auth={state.auth}
        projects={state.projects}
        agents={state.agents}
        selectedProject={effectiveProject}
        onSelectProject={setSelectedProject}
        workspace={state.settings.workspace}
        showSettings={showSettings}
        onToggleSettings={() => setShowSettings((v) => !v)}
      />

      <main className="workspace">
        <header className="workspace-header">
          <div className="workspace-heading">
            <h1 className="workspace-title">
              {effectiveProject ?? 'All Projects'}
            </h1>
            <p className="workspace-subtitle">{summaryText}</p>
          </div>

          <div className="voice-cluster">
            <span
              className={`voice-state voice-${voiceClass}`}
              title={voiceDetail}
              data-testid="voice-state"
            >
              <span className="voice-dot" aria-hidden="true" />
              <span>{voiceText}</span>
            </span>

            {state.voiceOn && (
              <button
                type="button"
                className={`btn-mute${muted ? ' is-muted' : ''}`}
                onClick={toggleMute}
                aria-pressed={muted}
                aria-label={muted ? 'Unmute microphone' : 'Mute microphone'}
                title={muted ? 'Unmute microphone' : 'Mute microphone'}
                data-testid="mute"
              >
                {muted ? <MicOffIcon size={14} /> : <MicIcon size={14} />}
                <span>{muted ? 'Unmute' : 'Mute'}</span>
              </button>
            )}

            <button
              type="button"
              className={`btn-voice-toggle${state.voiceOn ? ' is-on' : ''}`}
              onClick={() => window.api.setVoice(!state.voiceOn)}
              aria-pressed={state.voiceOn}
              data-testid="voice-toggle"
            >
              {state.voiceOn ? 'Turn voice off' : 'Turn voice on'}
            </button>
          </div>
        </header>

        <div className="workspace-body">
          {showSettings && (
            <Settings
              auth={state.auth}
              settings={state.settings}
              globalMode={state.globalMode}
              availableModels={state.availableModels}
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

          <form
            className="new-task-bar"
            onSubmit={submitNewTask}
            data-testid="new-task-form"
          >
            {effectiveProject === null && state.projects.length > 0 && (
              <select
                className="new-task-project"
                value={scopedTaskProject}
                onChange={(event) => setTaskProject(event.target.value)}
                aria-label="Project for new task"
                data-testid="new-task-project"
              >
                {state.projects.map((project) => (
                  <option key={project} value={project}>
                    {project}
                  </option>
                ))}
              </select>
            )}
            <input
              className="new-task-input"
              value={taskDraft}
              onChange={(event) => setTaskDraft(event.target.value)}
              disabled={!scopedTaskProject}
              placeholder={
                effectiveProject
                  ? `Start a new task in ${effectiveProject}…`
                  : scopedTaskProject
                    ? 'Describe a new task to launch a subagent…'
                    : 'Choose a workspace folder with projects to start tasks…'
              }
              aria-label="New task description"
              data-testid="new-task-input"
            />
            <button
              type="submit"
              className="new-task-submit"
              disabled={!scopedTaskProject || !taskDraft.trim()}
              data-testid="new-task-submit"
            >
              <PlusIcon size={14} />
              <span>Start task</span>
            </button>
          </form>

          {visibleAgents.length === 0 ? (
            <div className="empty-state">
              <span className="empty-state-icon" aria-hidden="true">
                <SparkleIcon size={20} />
              </span>
              <h2>
                {effectiveProject
                  ? `No subagents in ${effectiveProject}`
                  : 'No subagents running yet'}
              </h2>
              <p>
                {effectiveProject
                  ? `Launch a task above to start a subagent in ${effectiveProject}, or ask the orchestrator in the conversation pane.`
                  : 'Launch a task above or ask the orchestrator to start one — for example, “Start an agent in billing to fix the failing test”.'}
              </p>
            </div>
          ) : (
            <div className="grid">
              {visibleAgents.map((agent) => (
                <AgentCard
                  key={agent.id}
                  agent={agent}
                  targeted={state.target === agent.id}
                  availableModels={state.availableModels}
                  defaultModel={state.settings.agentModel}
                  defaultEffort={state.settings.agentEffort}
                />
              ))}
            </div>
          )}
        </div>
      </main>

      <Transcript
        entries={state.transcript}
        busy={state.orchestratorBusy}
        target={state.target}
        targetedAgent={targetedAgent}
        availableModels={state.availableModels}
        orchestratorModel={state.orchestratorModel}
        orchestratorEffort={state.orchestratorEffort}
        defaultAgentModel={state.settings.agentModel}
        defaultAgentEffort={state.settings.agentEffort}
        onSend={(text) => window.api.send(text)}
        onClearTarget={() => window.api.setTarget(undefined)}
      />
    </div>
  );
}
