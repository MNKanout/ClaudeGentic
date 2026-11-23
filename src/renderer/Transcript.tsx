import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type {
  AgentView,
  EffortLevel,
  ModelOption,
  TranscriptEntry,
} from '../shared/types';
import {
  EFFORT_LABEL,
  findModelOption,
  modelDisplayName,
  supportedEffortsFor,
  withCurrentModel,
} from '../shared/models';

const INHERIT = '';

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
  targetedAgent?: AgentView;
  availableModels: ModelOption[];
  orchestratorModel?: string;
  orchestratorEffort?: EffortLevel;
  defaultAgentModel?: string;
  defaultAgentEffort?: EffortLevel;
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

  const agent = props.target ? props.targetedAgent : undefined;
  const activeModels = withCurrentModel(
    props.availableModels,
    agent ? agent.model : props.orchestratorModel,
  );
  const resolvedAgentModel = agent?.model
    ? (findModelOption(activeModels, agent.model)?.id ?? agent.model)
    : undefined;
  const resolvedDefaultModel = props.defaultAgentModel
    ? (findModelOption(activeModels, props.defaultAgentModel)?.id ??
      props.defaultAgentModel)
    : undefined;
  const resolvedOrchModel = props.orchestratorModel
    ? (findModelOption(activeModels, props.orchestratorModel)?.id ??
      props.orchestratorModel)
    : '';

  const modelSelectValue = agent
    ? resolvedAgentModel === resolvedDefaultModel
      ? INHERIT
      : (resolvedAgentModel ?? INHERIT)
    : resolvedOrchModel;

  const efforts = supportedEffortsFor(
    activeModels,
    agent ? resolvedAgentModel : resolvedOrchModel || undefined,
  );
  const usableDefaultEffort =
    props.defaultAgentEffort && efforts.includes(props.defaultAgentEffort)
      ? props.defaultAgentEffort
      : undefined;
  const safeAgentEffort =
    agent?.effort && efforts.includes(agent.effort) ? agent.effort : undefined;
  const safeOrchEffort =
    props.orchestratorEffort && efforts.includes(props.orchestratorEffort)
      ? props.orchestratorEffort
      : undefined;
  const effortSelectValue = agent
    ? safeAgentEffort === usableDefaultEffort
      ? INHERIT
      : (safeAgentEffort ?? INHERIT)
    : (safeOrchEffort ?? INHERIT);

  const changeModel = (value: string) => {
    if (agent && props.target) {
      const nextModel = value === INHERIT ? undefined : value;
      const effectiveModel = nextModel ?? props.defaultAgentModel;
      const nextEfforts = supportedEffortsFor(activeModels, effectiveModel);
      const keepEffort = agent.effort && nextEfforts.includes(agent.effort);
      window.api.setAgentModel(
        props.target,
        nextModel,
        agent.effort && !keepEffort ? null : undefined,
      );
      return;
    }
    const nextModel = value || undefined;
    const nextEfforts = supportedEffortsFor(activeModels, nextModel);
    const keepEffort =
      props.orchestratorEffort &&
      nextEfforts.includes(props.orchestratorEffort);
    window.api.setOrchestratorModel(
      nextModel,
      props.orchestratorEffort && !keepEffort ? null : undefined,
    );
  };

  const changeEffort = (value: string) => {
    const nextEffort = value === INHERIT ? null : (value as EffortLevel);
    if (agent && props.target) {
      window.api.setAgentModel(props.target, agent.model, nextEffort);
      return;
    }
    window.api.setOrchestratorModel(props.orchestratorModel, nextEffort);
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
      <div className="chat-controls" data-testid="chat-model-bar">
        <span className="chat-target">
          {agent && props.target ? `Agent: ${props.target}` : 'Orchestrator'}
        </span>
        <select
          value={modelSelectValue}
          onChange={(event) => changeModel(event.target.value)}
          aria-label={
            agent && props.target
              ? `${props.target} model`
              : 'Orchestrator model'
          }
          data-testid="chat-model"
        >
          {agent && (
            <option value={INHERIT}>
              Default ({modelDisplayName(activeModels, props.defaultAgentModel)}
              )
            </option>
          )}
          {activeModels.map((model) => (
            <option key={model.id} value={model.id}>
              {model.name}
            </option>
          ))}
        </select>
        {efforts.length > 0 && (
          <select
            value={effortSelectValue}
            onChange={(event) => changeEffort(event.target.value)}
            aria-label={
              agent && props.target
                ? `${props.target} thinking effort`
                : 'Orchestrator thinking effort'
            }
            data-testid="chat-effort"
          >
            <option value={INHERIT}>
              Default
              {agent && usableDefaultEffort
                ? ` (${EFFORT_LABEL[usableDefaultEffort]})`
                : ''}
            </option>
            {efforts.map((level) => (
              <option key={level} value={level}>
                {EFFORT_LABEL[level]}
              </option>
            ))}
          </select>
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
