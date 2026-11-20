import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { TranscriptEntry } from '../shared/types';

const LABEL = { you: 'You', orchestrator: 'Orchestrator', system: 'App' };
// Within this many pixels of the bottom counts as reading the latest lines.
const NEAR_BOTTOM = 48;

const time = (t: number) =>
  new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

export function Transcript(props: {
  entries: TranscriptEntry[];
  busy: boolean;
  // The agent the user is talking to, if any.
  target?: string;
  onSend: (text: string) => void;
}) {
  const [draft, setDraft] = useState('');
  const list = useRef<HTMLDivElement>(null);
  // Follow new lines only while the user is at the bottom: scrolling up to
  // read stays put.
  const following = useRef(true);
  const last = props.entries.at(-1);

  useLayoutEffect(() => {
    const el = list.current;
    if (el && following.current) el.scrollTop = el.scrollHeight;
  }, [last?.time, props.entries.length, props.busy]);

  useEffect(() => {
    const el = list.current;
    if (!el) return;
    const onScroll = () => {
      following.current =
        el.scrollHeight - el.scrollTop - el.clientHeight < NEAR_BOTTOM;
    };
    el.addEventListener('scroll', onScroll);
    return () => el.removeEventListener('scroll', onScroll);
  }, []);

  const submit = (event: React.FormEvent) => {
    event.preventDefault();
    if (!draft.trim()) return;
    following.current = true;
    props.onSend(draft);
    setDraft('');
  };

  return (
    <section className="transcript">
      <h1>Conversation</h1>
      <div className="messages" ref={list} data-testid="messages">
        {props.entries.length === 0 && (
          <p className="muted">
            Say or type what you want, for example “start an agent in billing to
            fix the failing test”.
          </p>
        )}
        {props.entries.map((entry, i) => (
          <div
            key={`${entry.time}-${i}`}
            className={`message ${entry.speaker}${entry.tone ? ` ${entry.tone}` : ''}`}
          >
            <div className="meta">
              <strong>{LABEL[entry.speaker]}</strong>
              {entry.via === 'voice' && <span className="via">spoken</span>}
              <time>{time(entry.time)}</time>
            </div>
            <p>{entry.text}</p>
          </div>
        ))}
        {props.busy && (
          <p className="muted thinking">Orchestrator is thinking…</p>
        )}
      </div>
      <form onSubmit={submit}>
        <input
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          placeholder={
            props.target
              ? `Message ${props.target}…`
              : 'Talk to the orchestrator…'
          }
          aria-label={
            props.target
              ? `Message to ${props.target}`
              : 'Message to the orchestrator'
          }
          autoFocus
        />
        <button type="submit">Send</button>
      </form>
    </section>
  );
}
