import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import {
  EFFORT_LABEL,
  findModelOption,
  modelDisplayName,
  modelLabel,
  supportedEffortsFor,
  withCurrentModel,
} from '../shared/models';
import type {
  ActivityEntry,
  AgentView,
  EffortLevel,
  ModelOption,
  SlashCommandView,
  TranscriptEntry,
} from '../shared/types';
import { ApprovalSummary } from './ApprovalSummary';
import { MINI_BOSS } from '../shared/agentLook';
import { Avatar, avatarState } from './Avatar';
import { ArrowUpIcon, MicIcon, MicOffIcon, WaveformIcon, XIcon } from './icons';
import { Dropdown } from './Dropdown';
import {
  localOptions,
  localValue,
  pickLocal,
  useLocalModels,
} from './localModels';
import { RecordingWave } from './RecordingWave';
import { SHORTCUT_HINT } from './shortcuts';
import {
  SlashMenu,
  commandToRun,
  filterCommands,
  menuHint,
  menuKey,
  menuQuery,
} from './slashMenu';

const INHERIT = '';

const LABEL = { you: 'You', orchestrator: 'Orchestrator', system: 'App' };
// Within this many pixels of the bottom counts as reading the latest lines.
const NEAR_BOTTOM = 48;

const time = (t: number) =>
  new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

// One line of an agent's activity as part of its conversation: who it is
// from, and the words without the log's own prefix.
export function threadLine(entry: ActivityEntry): {
  role: 'you' | 'orchestrator' | 'agent' | 'tool' | 'note' | 'error';
  label?: string;
  text: string;
} {
  const text = entry.text.replace(/^(Task|Follow-up|Finished): /, '');
  switch (entry.kind) {
    case 'you':
      return { role: 'you', label: 'You', text };
    case 'task':
    case 'orchestrator':
      return { role: 'orchestrator', label: 'Orchestrator', text };
    case 'agent':
      return { role: 'agent', text };
    case 'tool':
      return { role: 'tool', text };
    case 'error':
      return { role: 'error', text };
    case 'result':
      // The agent's answer. When it repeats the agent's last message, that
      // message isn't kept, so this is often the only place the answer is.
      return { role: 'agent', text };
    default:
      return { role: 'note', text: entry.text };
  }
}

export type VoiceControls = {
  // Voice mode: the spoken conversation.
  voiceOn: boolean;
  // Dictation: what the user says lands in the chat box.
  dictating: boolean;
  // A short status while either is on ("Listening", "Starting voice…").
  status?: string;
  // The microphone is recording: the chat box shows the live waveform.
  recording?: boolean;
  // How loud the microphone is right now (RMS, 0 to 1).
  level?: () => number;
  onToggleVoice: () => void;
  onToggleDictation: () => void;
  // Voice mode only: the mic button mutes the microphone instead.
  muted?: boolean;
  onToggleMute?: () => void;
};

export function Transcript(props: {
  // Folded away: kept (the draft stays), out of sight and the tab order.
  folded?: boolean;
  entries: TranscriptEntry[];
  busy: boolean;
  // The project or agent the user is talking to (its name), if any: the pane
  // then shows that agent's conversation instead of the orchestrator's.
  target?: string;
  targetedAgent?: AgentView;
  // The picked agent has stopped: its conversation is read-only.
  readOnly?: boolean;
  // Why the last message to the picked project or agent wasn't delivered.
  notice?: string;
  voice?: VoiceControls;
  availableModels: ModelOption[];
  orchestratorModel?: string;
  orchestratorEffort?: EffortLevel;
  defaultAgentModel?: string;
  defaultAgentEffort?: EffortLevel;
  // The slash commands main lets the chat box run here (none: no agent
  // runs for the target, or they aren't listed yet).
  commands?: SlashCommandView[];
  onSend: (text: string) => void;
  // "/name args" typed in the box; without it, it's sent as text.
  onCommand?: (name: string, args: string) => void;
  onClearTarget?: () => void;
}) {
  const [draft, setDraft] = useState('');
  // The slash menu: the highlighted command, and the draft Escape closed
  // it for (it opens again once the draft changes).
  const [menuActive, setMenuActive] = useState(0);
  const [menuClosedFor, setMenuClosedFor] = useState<string>();
  const input = useRef<HTMLInputElement>(null);
  const menuId = useId();
  const list = useRef<HTMLDivElement>(null);
  // Follow new lines only while the user is at the bottom: scrolling up to
  // read stays put.
  const following = useRef(true);
  const thread = props.target ? props.targetedAgent : undefined;
  const lines = thread?.activity ?? [];
  const last = props.target ? lines.at(-1) : props.entries.at(-1);
  const count = props.target ? lines.length : props.entries.length;

  useLayoutEffect(() => {
    const el = list.current;
    if (el && following.current) el.scrollTop = el.scrollHeight;
  }, [last?.time, count, props.busy, props.target, props.notice]);

  // Dictation: the words the user said land in the box, to edit and send.
  useEffect(
    () =>
      window.api.onDictation((text) =>
        setDraft((prev) => (prev.trim() ? `${prev.trimEnd()} ${text}` : text)),
      ),
    [],
  );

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
    if (!draft.trim() || targetStopped) return;
    following.current = true;
    const command = props.onCommand && commandToRun(draft, props.commands);
    if (command) props.onCommand!(command.name, command.args);
    else props.onSend(draft);
    setDraft('');
  };

  const clearTarget = () => {
    if (props.onClearTarget) {
      props.onClearTarget();
    } else {
      window.api.setTarget(undefined);
    }
  };

  const agent = props.target ? props.targetedAgent : undefined;
  // Talking to an agent that has stopped: read-only, like an archived
  // session. Clear the target to talk to the orchestrator again.
  const targetStopped = props.readOnly === true;

  // The slash menu, while a command's name is being typed.
  const query =
    props.onCommand && !targetStopped ? menuQuery(draft) : undefined;
  const menuOpen = query !== undefined && menuClosedFor !== draft;
  const menuItems = menuOpen ? filterCommands(props.commands ?? [], query) : [];
  const active = Math.min(menuActive, Math.max(0, menuItems.length - 1));
  const runningAgent =
    agent && agent.status !== 'stopped' && agent.status !== 'error'
      ? agent
      : undefined;
  const hint = menuOpen
    ? menuHint({
        commands: props.commands,
        matches: menuItems.length,
        query,
        target: props.target,
        agent: runningAgent && {
          name: runningAgent.name,
          status: runningAgent.status,
          helpersWorking: runningAgent.helpers?.some(
            (h) => h.status === 'working',
          ),
        },
      })
    : undefined;
  const pickCommand = (index: number) => {
    const command = menuItems[index];
    if (!command) return;
    setDraft(`/${command.name} `);
    setMenuActive(0);
    input.current?.focus();
  };
  const onComposerKey = (event: React.KeyboardEvent<HTMLInputElement>) => {
    // An input method's keys (Enter commits what it composed) are its own.
    if (!menuOpen || event.nativeEvent.isComposing) return;
    const action = menuKey(event.key, active, menuItems, query);
    if (action.kind === 'none' || action.kind === 'send') return;
    event.preventDefault();
    if (action.kind === 'move') setMenuActive(action.index);
    else if (action.kind === 'pick') pickCommand(action.index);
    else setMenuClosedFor(draft);
  };
  useEffect(() => {
    if (menuOpen)
      document
        .getElementById(`${menuId}-${active}`)
        ?.scrollIntoView?.({ block: 'nearest' });
  }, [menuOpen, active, menuId]);
  // A local agent's model is LM Studio's, listed apart from Claude's.
  const activeModels = withCurrentModel(
    props.availableModels,
    agent ? (agent.local ? undefined : agent.model) : props.orchestratorModel,
  );
  const localModels = useLocalModels(Boolean(agent));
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

  const modelSelectValue = agent?.local
    ? localValue(agent.local)
    : agent
      ? resolvedAgentModel === resolvedDefaultModel
        ? INHERIT
        : (resolvedAgentModel ?? INHERIT)
      : resolvedOrchModel;

  // A local model takes no effort (Thinking is hidden).
  const efforts = agent?.local
    ? []
    : supportedEffortsFor(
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
      if (pickLocal(agent, value, INHERIT)) return;
      const nextModel = value === INHERIT ? undefined : value;
      const effectiveModel = nextModel ?? props.defaultAgentModel;
      const nextEfforts = supportedEffortsFor(activeModels, effectiveModel);
      const keepEffort = agent.effort && nextEfforts.includes(agent.effort);
      window.api.setAgentModel(
        agent.id,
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
      window.api.setAgentModel(agent.id, agent.model, nextEffort);
      return;
    }
    window.api.setOrchestratorModel(props.orchestratorModel, nextEffort);
  };

  return (
    <section
      className="transcript"
      aria-label="Conversation"
      inert={props.folded === true}
    >
      <header className="transcript-header top-bar">
        <div className="transcript-title-row">
          <span className="pane-title-row">
            {thread ? (
              <Avatar
                id={thread.id}
                state={avatarState(thread)}
                size={26}
                title={thread.name}
              />
            ) : (
              !props.target && (
                <Avatar
                  id="orchestrator"
                  boss
                  state={props.busy ? 'working' : 'idle'}
                  size={26}
                />
              )
            )}
            <h2 className="pane-title">
              {thread ? (
                <>
                  {thread.name}
                  <span className="agent-role"> · {MINI_BOSS}</span>
                </>
              ) : (
                (props.target ?? 'Home')
              )}
            </h2>
          </span>
          {props.target && (
            <span className="target-pill" data-testid="target-bar">
              <span className="target-pill-label">
                {thread ? (
                  <>
                    Talking to <strong>{thread.name}</strong> in {thread.id}
                  </>
                ) : (
                  'New conversation'
                )}
              </span>
              <button
                type="button"
                className="target-pill-clear"
                onClick={clearTarget}
                aria-label="Back to Home"
                title="Back to Home"
                data-testid="clear-target"
              >
                <XIcon size={12} />
              </button>
            </span>
          )}
        </div>
      </header>

      <div className="messages" ref={list} data-testid="messages">
        {props.target ? (
          <>
            {lines.length === 0 && (
              <div className="messages-empty">
                <p className="messages-empty-title">{props.target}</p>
                <p className="messages-empty-hint">
                  Say or type what to do, and an agent starts in {props.target}.
                  It can only reach that project&apos;s folder.
                </p>
              </div>
            )}
            {lines.map((entry, i) => {
              // The waiting request shows as its own box below.
              if (entry.text.startsWith('Waiting for approval: ')) return null;
              const line = threadLine(entry);
              if (line.role === 'tool' || line.role === 'note')
                return (
                  <div
                    key={`${entry.time}-${i}`}
                    className={`thread-${line.role}`}
                    data-testid={`thread-${line.role}`}
                  >
                    {line.text}
                  </div>
                );
              const speaker =
                line.role === 'you'
                  ? 'you'
                  : line.role === 'error'
                    ? 'system'
                    : 'orchestrator';
              return (
                <div
                  key={`${entry.time}-${i}`}
                  className={`message ${speaker}${line.role === 'error' ? ' error' : ''}${line.role === 'agent' ? ' agent' : ''}`}
                  data-testid={`thread-${line.role}`}
                >
                  {line.role !== 'error' && (
                    <div className="meta">
                      <strong>{line.label ?? thread?.name}</strong>
                      <time>{time(entry.time)}</time>
                    </div>
                  )}
                  <div className="message-bubble">
                    <p>{line.text}</p>
                  </div>
                </div>
              );
            })}
            {thread?.approvals.map((approval) => (
              <div
                key={approval.id}
                className="thread-approval"
                data-testid="thread-approval"
              >
                <ApprovalSummary approval={approval} />
                <div className="approval-actions">
                  <button
                    type="button"
                    className="btn-allow"
                    onClick={() =>
                      window.api.answerApproval(thread.id, approval.id, true)
                    }
                  >
                    Allow
                  </button>
                  <button
                    type="button"
                    className="btn-deny"
                    onClick={() =>
                      window.api.answerApproval(thread.id, approval.id, false)
                    }
                  >
                    Deny
                  </button>
                </div>
              </div>
            ))}
            {(thread?.status === 'working' ||
              thread?.status === 'starting') && (
              <div className="thinking-indicator" aria-live="polite">
                <span className="thinking-dots" aria-hidden="true">
                  <span />
                  <span />
                  <span />
                </span>
                <span>{thread.name} is working…</span>
              </div>
            )}
            {props.notice && (
              <div
                className="message system error"
                data-testid="thread-notice"
                role="status"
              >
                <div className="message-bubble">
                  <p>{props.notice}</p>
                </div>
              </div>
            )}
          </>
        ) : (
          <>
            {props.entries.length === 0 && (
              <div className="messages-empty">
                <p className="messages-empty-title">Home</p>
                <p className="messages-empty-hint">
                  Talk to the main boss here, for example “start an agent in
                  billing to fix the failing test”, or pick a project on the
                  left to talk to it.
                </p>
              </div>
            )}
            {props.entries.map((entry, i) => (
              <div
                key={`${entry.time}-${i}`}
                className={`message ${entry.speaker}${entry.tone ? ` ${entry.tone}` : ''}`}
              >
                {entry.speaker !== 'system' && (
                  <div className="meta">
                    <strong>{LABEL[entry.speaker]}</strong>
                    {entry.via === 'voice' && (
                      <span className="via" title="Spoken via microphone">
                        <MicIcon size={10} />
                        <span>spoken</span>
                      </span>
                    )}
                    <time>{time(entry.time)}</time>
                  </div>
                )}
                <div className="message-bubble">
                  <p>{entry.text}</p>
                </div>
              </div>
            ))}
            {props.busy && (
              <div className="thinking-indicator" aria-live="polite">
                <span className="thinking-dots" aria-hidden="true">
                  <span />
                  <span />
                  <span />
                </span>
                <span>Main boss is thinking…</span>
              </div>
            )}
          </>
        )}
      </div>

      <div className="composer-dock">
        <div className="chat-controls" data-testid="chat-model-bar">
          <span className="chat-target">
            {agent
              ? `${agent.name} · ${MINI_BOSS}`
              : props.target
                ? props.target
                : 'Main boss'}
          </span>
          <div className="chat-selects">
            <Dropdown
              size="sm"
              label={
                agent && props.target
                  ? `${props.target} model`
                  : 'Orchestrator model'
              }
              value={modelSelectValue}
              onChange={changeModel}
              options={[
                ...(agent
                  ? [
                      {
                        value: INHERIT,
                        label: `Default (${modelDisplayName(activeModels, props.defaultAgentModel)})`,
                      },
                    ]
                  : []),
                ...activeModels.map((model) => ({
                  value: model.id,
                  label: modelLabel(model, agent?.mode),
                })),
                ...(agent ? localOptions(localModels, agent.local) : []),
              ]}
              testId="chat-model"
            />
            {efforts.length > 0 && (
              <Dropdown
                size="sm"
                label={
                  agent && props.target
                    ? `${props.target} thinking effort`
                    : 'Orchestrator thinking effort'
                }
                value={effortSelectValue}
                onChange={changeEffort}
                options={[
                  {
                    value: INHERIT,
                    label: `Default${agent && usableDefaultEffort ? ` (${EFFORT_LABEL[usableDefaultEffort]})` : ''}`,
                  },
                  ...efforts.map((level) => ({
                    value: level,
                    label: EFFORT_LABEL[level],
                  })),
                ]}
                testId="chat-effort"
              />
            )}
          </div>
        </div>
        <form className="composer-form" onSubmit={submit}>
          {menuOpen && (
            <SlashMenu
              id={menuId}
              items={menuItems}
              active={active}
              hint={hint}
              onPick={pickCommand}
              onHover={setMenuActive}
            />
          )}
          <input
            ref={input}
            value={draft}
            onChange={(event) => {
              setDraft(event.target.value);
              setMenuActive(0);
            }}
            onKeyDown={onComposerKey}
            role="combobox"
            aria-autocomplete="list"
            aria-expanded={menuOpen && menuItems.length > 0}
            aria-controls={menuOpen && menuItems.length ? menuId : undefined}
            aria-activedescendant={
              menuOpen && menuItems.length ? `${menuId}-${active}` : undefined
            }
            placeholder={
              targetStopped
                ? `${props.target} has stopped. Clear the target to talk to the main boss.`
                : props.voice?.dictating
                  ? 'Listening…'
                  : props.target
                    ? `Message ${thread?.name ?? props.target}…`
                    : 'Talk to the main boss…'
            }
            disabled={targetStopped}
            data-testid="composer-input"
            aria-label={
              props.target
                ? `Message to ${props.target}`
                : 'Message to the orchestrator'
            }
            autoFocus
          />
          {props.voice?.recording && props.voice.level && (
            <RecordingWave level={props.voice.level} />
          )}
          {props.voice && (
            <>
              {props.voice.voiceOn ? (
                // In voice mode the mic mutes and unmutes it; voice mode
                // stays on.
                <button
                  type="button"
                  className={`composer-icon${props.voice.muted ? ' muted' : ''}`}
                  onClick={props.voice.onToggleMute}
                  aria-pressed={props.voice.muted === true}
                  aria-label={
                    props.voice.muted ? 'Unmute microphone' : 'Mute microphone'
                  }
                  title={
                    props.voice.muted
                      ? `Unmute: the app can't hear you (${SHORTCUT_HINT.mute})`
                      : `Mute the microphone, voice mode stays on (${SHORTCUT_HINT.mute})`
                  }
                  data-testid="mute-toggle"
                >
                  {props.voice.muted ? (
                    <MicOffIcon size={15} />
                  ) : (
                    <MicIcon size={15} />
                  )}
                </button>
              ) : (
                <button
                  type="button"
                  className={`composer-icon${props.voice.dictating ? ' active' : ''}`}
                  onClick={props.voice.onToggleDictation}
                  aria-pressed={props.voice.dictating}
                  aria-label={
                    props.voice.dictating ? 'Stop dictation' : 'Dictate'
                  }
                  title={
                    props.voice.dictating
                      ? 'Stop dictation'
                      : 'Dictate: speak, and your words land here'
                  }
                  data-testid="dictation-toggle"
                >
                  <MicIcon size={15} />
                </button>
              )}
              <button
                type="button"
                className={`composer-icon${props.voice.voiceOn ? ' active' : ''}`}
                onClick={props.voice.onToggleVoice}
                aria-pressed={props.voice.voiceOn}
                aria-label={
                  props.voice.voiceOn ? 'End voice mode' : 'Voice mode'
                }
                title={
                  props.voice.voiceOn
                    ? `End voice mode (${SHORTCUT_HINT.voice})`
                    : `Voice mode: talk with the app out loud (${SHORTCUT_HINT.voice})`
                }
                data-testid="voice-toggle"
              >
                <WaveformIcon size={15} />
              </button>
            </>
          )}
          <button
            type="submit"
            className="composer-send"
            disabled={!draft.trim() || targetStopped}
            aria-label="Send message"
            title="Send"
          >
            <ArrowUpIcon size={15} />
          </button>
        </form>
        {props.voice?.status && (
          <p className="composer-status" data-testid="voice-state">
            {props.voice.status}
          </p>
        )}
      </div>
    </section>
  );
}
