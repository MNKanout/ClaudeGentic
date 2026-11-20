import { useEffect, useRef, useState } from 'react';
import type { AppState, Mode } from '../shared/types';
import { AgentCard, MODE_NAME } from './AgentCard';
import { Transcript } from './Transcript';
import { type MicStatus, VoiceClient } from './voiceClient';

const EMPTY: AppState = {
  agents: [],
  transcript: [],
  orchestratorBusy: false,
  voice: { status: 'stopped' },
  globalMode: 'manual',
};

// Bypass is never global: it is set on one card at a time.
const GLOBAL_MODES: Mode[] = ['manual', 'acceptEdits', 'auto'];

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
  const [muted, setMuted] = useState(false);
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
    voice.current?.setMuted(!muted);
    setMuted(!muted);
  };

  const voiceText =
    state.voice.status === 'ready'
      ? MIC_LABEL[mic.status]
      : state.voice.status === 'error'
        ? 'Voice unavailable'
        : state.voice.status === 'starting'
          ? 'Voice starting…'
          : 'Voice off';
  const voiceDetail =
    state.voice.status === 'ready' ? mic.detail : state.voice.text;

  return (
    <div className="layout">
      <section className="agents">
        <header className="voice-bar">
          <h1>Agents</h1>
          <span
            className={`voice-state voice-${muted ? 'muted' : mic.status}`}
            title={voiceDetail}
            data-testid="voice-state"
          >
            {muted ? 'Muted' : voiceText}
          </span>
          <button
            type="button"
            onClick={toggleMute}
            aria-pressed={muted}
            data-testid="mute"
          >
            {muted ? 'Unmute' : 'Mute'}
          </button>
          <label className="mode-control">
            Global mode
            <select
              value={state.globalMode}
              onChange={(event) =>
                window.api.setGlobalMode(event.target.value as Mode)
              }
              data-testid="global-mode"
            >
              {GLOBAL_MODES.map((mode) => (
                <option key={mode} value={mode}>
                  {MODE_NAME[mode]}
                </option>
              ))}
            </select>
          </label>
        </header>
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
                key={agent.project}
                agent={agent}
                targeted={state.target === agent.project}
              />
            ))}
          </div>
        )}
      </section>
      <Transcript
        entries={state.transcript}
        busy={state.orchestratorBusy}
        target={state.target}
        onSend={(text) => window.api.send(text)}
      />
    </div>
  );
}
