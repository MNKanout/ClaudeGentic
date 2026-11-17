import { useEffect, useState } from 'react';
import type { AppState } from '../shared/types';
import { AgentCard } from './AgentCard';
import { Transcript } from './Transcript';

const EMPTY: AppState = { agents: [], transcript: [], orchestratorBusy: false };

export function App() {
  const [state, setState] = useState<AppState>(EMPTY);

  useEffect(() => {
    void window.api.getState().then(setState);
    return window.api.onState(setState);
  }, []);

  return (
    <div className="layout">
      <section className="agents">
        <h1>Agents</h1>
        {state.agents.length === 0 ? (
          <p className="muted">
            No agents yet. Ask the orchestrator to start one.
          </p>
        ) : (
          <div className="grid">
            {state.agents.map((agent) => (
              <AgentCard key={agent.project} agent={agent} />
            ))}
          </div>
        )}
      </section>
      <Transcript
        entries={state.transcript}
        busy={state.orchestratorBusy}
        onSend={(text) => window.api.send(text)}
      />
    </div>
  );
}
