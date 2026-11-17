import type { AgentView } from '../shared/types';

const time = (t: number) =>
  new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

export function AgentCard({ agent }: { agent: AgentView }) {
  const recent = agent.activity.slice(-6).reverse();
  return (
    <article className="card">
      <header>
        <h2>{agent.project}</h2>
        <span className={`status status-${agent.status}`}>{agent.status}</span>
      </header>
      {agent.error && <p className="error">{agent.error}</p>}
      <ul className="activity">
        {recent.map((entry, i) => (
          <li key={`${entry.time}-${i}`}>
            <time>{time(entry.time)}</time> {entry.text}
          </li>
        ))}
      </ul>
    </article>
  );
}
