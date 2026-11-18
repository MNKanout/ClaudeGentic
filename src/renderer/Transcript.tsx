import { useEffect, useRef, useState } from 'react';
import type { TranscriptEntry } from '../shared/types';

const LABEL = { you: 'You', orchestrator: 'Orchestrator', system: 'System' };

export function Transcript(props: {
  entries: TranscriptEntry[];
  busy: boolean;
  onSend: (text: string) => void;
}) {
  const [draft, setDraft] = useState('');
  const end = useRef<HTMLDivElement>(null);

  useEffect(() => {
    end.current?.scrollIntoView({ block: 'end' });
  }, [props.entries.length]);

  const submit = (event: React.FormEvent) => {
    event.preventDefault();
    if (!draft.trim()) return;
    props.onSend(draft);
    setDraft('');
  };

  return (
    <section className="transcript">
      <h1>Conversation</h1>
      <div className="messages">
        {props.entries.map((entry, i) => (
          <p key={`${entry.time}-${i}`} className={`message ${entry.speaker}`}>
            <strong>
              {LABEL[entry.speaker]}
              {entry.via === 'voice' && <span className="via"> (spoken)</span>}
            </strong>{' '}
            {entry.text}
          </p>
        ))}
        {props.busy && <p className="muted">Orchestrator is thinking…</p>}
        <div ref={end} />
      </div>
      <form onSubmit={submit}>
        <input
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          placeholder="Talk to the orchestrator…"
          aria-label="Message to the orchestrator"
          autoFocus
        />
        <button type="submit">Send</button>
      </form>
    </section>
  );
}
