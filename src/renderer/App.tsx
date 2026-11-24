import { useEffect, useRef, useState } from 'react';
import type { AppState } from '../shared/types';
import { AgentCard } from './AgentCard';
import { Login } from './Login';
import { Settings } from './Settings';
import { Transcript } from './Transcript';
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
  connecting: 'Connecting…',
  listening: 'Listening',
  'hearing-you': 'Hearing you',
  speaking: 'Speaking',
  error: 'Voice error',
};

export function App() {
  const [state, setState] = useState<AppState>(EMPTY);
  const [mic, setMic] = useState<{ status: MicStatus; detail?: string }>({
    status: 'off',
  });
  // Mute keeps the voice process running but stops sending the microphone.
  // Turning voice off (the switch) stops the voice process entirely.
  const [muted, setMuted] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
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

  // Turning voice off clears Mute, so turning it back on starts live.
  useEffect(() => {
    if (!state.voiceOn) {
      setMuted(false);
      voice.current?.setMuted(false);
    }
  }, [state.voiceOn]);

  const toggleMute = () => {
    const next = !muted;
    setMuted(next);
    voice.current?.setMuted(next);
  };

  // (Re)connect whenever the voice process becomes ready on a new port.
  const port = state.voice.status === 'ready' ? state.voice.port : undefined;
  useEffect(() => {
    if (!port) return;
    void window.api.getVoiceConnectInfo().then((info) => {
      if (info) void voice.current?.connect(info);
    });
    return () => void voice.current?.disconnect();
  }, [port]);

  const voiceText =
    state.voiceOn && muted
      ? 'Muted'
      : state.voice.status === 'ready'
        ? MIC_LABEL[mic.status]
        : state.voice.status === 'error'
          ? 'Voice unavailable'
          : state.voice.status === 'starting'
            ? 'Voice starting…'
            : 'Voice off';
  const voiceDetail =
    state.voice.status === 'ready' ? mic.detail : state.voice.text;

  const targetedAgent = state.target
    ? state.agents.find((a) => a.id === state.target)
    : undefined;

  if (state.auth.status !== 'signed-in' && !window.api.testMode) {
    return <Login auth={state.auth} />;
  }

  return (
    <div className="layout">
      <section className="agents">
        <header className="voice-bar">
          <h1>Agents</h1>
          <span
            className={`voice-state voice-${
              state.voiceOn && muted
                ? 'muted'
                : state.voice.status === 'ready'
                  ? mic.status
                  : state.voice.status === 'error'
                    ? 'error'
                    : state.voice.status === 'starting'
                      ? 'connecting'
                      : 'off'
            }`}
            title={voiceDetail}
            data-testid="voice-state"
          >
            {voiceText}
          </span>
          {state.voiceOn && (
            <button
              type="button"
              onClick={toggleMute}
              aria-pressed={muted}
              data-testid="mute"
            >
              {muted ? 'Unmute' : 'Mute'}
            </button>
          )}
          <button
            type="button"
            onClick={() => window.api.setVoice(!state.voiceOn)}
            aria-pressed={state.voiceOn}
            data-testid="voice-toggle"
          >
            {state.voiceOn ? 'Turn voice off' : 'Turn voice on'}
          </button>
          <button
            type="button"
            onClick={() => setShowSettings(!showSettings)}
            aria-expanded={showSettings}
            data-testid="settings-toggle"
          >
            Settings
          </button>
        </header>
        {showSettings && (
          <Settings
            auth={state.auth}
            settings={state.settings}
            globalMode={state.globalMode}
            availableModels={state.availableModels}
          />
        )}
        {state.target && (
          <p className="target-bar" data-testid="target-bar">
            Talking to <strong>{state.target}</strong>. What you say or type
            goes to this agent.
            <button
              type="button"
              onClick={() => window.api.setTarget(undefined)}
              aria-label="Stop talking to this agent"
              data-testid="clear-target"
            >
              ×
            </button>
          </p>
        )}
        {state.configError && (
          <p className="error" data-testid="config-error">
            Config: {state.configError}
          </p>
        )}
        {state.voice.status === 'error' && state.voice.text && (
          <p className="error" data-testid="voice-error">
            {state.voice.text}
          </p>
        )}
        {state.voice.status === 'starting' && state.voice.text && (
          <p className="muted" data-testid="voice-starting">
            {state.voice.text}
          </p>
        )}
        {state.voice.status === 'ready' &&
          mic.status === 'error' &&
          mic.detail && <p className="error">{mic.detail}</p>}
        {state.agents.length === 0 ? (
          <p className="muted">
            No agents yet. Ask the orchestrator to start one.
          </p>
        ) : (
          <div className="grid">
            {state.agents.map((agent) => (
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
      </section>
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
      />
    </div>
  );
}
