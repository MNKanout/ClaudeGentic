import { useEffect, useRef, useState } from 'react';
import type {
  AgentView,
  ChatTarget,
  EffortLevel,
  HelperView,
  ModelOption,
  ProjectInfo,
} from '../shared/types';
import { modelDisplayName } from '../shared/models';
import { AgentCard, MODE_NAME } from './AgentCard';
import { MINI_BOSS } from '../shared/agentLook';
import { PULSE_MS, moreLabel, shownHelpers, workingOn } from './helperList';

export { moreLabel, shownHelpers };
import { Avatar, avatarState } from './Avatar';

// The chain of command as a tree: you, the main boss (the orchestrator),
// one lead (mini boss) per project or chat, and each lead's helpers. A link
// lights up with dots moving down when work is handed down, and up when a
// result comes back; an agent at work glows. Each lead and helper shows,
// in one line, what it is working on right now. A click on a lead (or one of
// its helpers) only shows its card (mode, model, approvals, stop) beside the
// Flow: the chat moves to it only with the card's Talk to it, so a click to
// answer an approval or look at its settings never starts a conversation. A
// click on the main boss offers to talk to it the same way.

const NODE_W = 172;
const NODE_H = 58;
// Leads are taller: under the name and project, a line says what it is
// working on, and a last one its permission mode and model.
const LEAD_H = 86;
// Helpers sit a little to the right of their lead, on a rail down its left.
const HELPER_W = 148;
const HELPER_SHIFT = 12;
const COL = 196;
const ROW = { you: 16, boss: 112, lead: 226, helper: 354 };
const HELPER_STEP = 70;

export type Flow = 'down' | 'up' | 'active' | 'idle';

const recent = (time: number | undefined, now: number) =>
  time !== undefined && now - time < PULSE_MS;

const working = (agent: AgentView) =>
  agent.status === 'working' || agent.status === 'starting';

const isLive = (agent: AgentView) =>
  agent.status !== 'stopped' && agent.status !== 'error';

const latest = (list: AgentView[]) =>
  list.reduce<AgentView | undefined>(
    (best, a) => (!best || a.startedAt >= best.startedAt ? a : best),
    undefined,
  );

// The agent the chat talks to: the one picked, or a picked project's latest
// running agent (else its latest). The chat pane and the Flow's ring and
// card all use this, so the controls shown are for the agent you talk to,
// never another agent of the same project.
export function agentForTarget(
  agents: AgentView[],
  target: ChatTarget | undefined,
): AgentView | undefined {
  if (!target) return undefined;
  if ('agent' in target) return agents.find((a) => a.id === target.agent);
  const mine = agents.filter((a) => a.project === target.project);
  return latest(mine.filter(isLive)) ?? latest(mine);
}

// The lead whose card the Flow shows, once the chat target changed (in the
// Flow, the sidebar or a card): the agent the chat now talks to. At Home a
// stopped lead's card stays: its own Stop button sends the chat Home, and
// Start again, its logs and its last result must stay in reach. A running
// lead's card goes, as the user chose to go Home.
export function nextViewed(
  viewedId: string | undefined,
  agents: AgentView[],
  target: ChatTarget | undefined,
): string | undefined {
  if (target) return agentForTarget(agents, target)?.id;
  const viewed = agents.find((a) => a.id === viewedId);
  return viewed && !isLive(viewed) ? viewed.id : undefined;
}

// Its helpers still work (in the background, after its own turn ended).
const helpersWork = (agent: AgentView) =>
  Boolean(agent.helpers?.some((h) => h.status === 'working'));

// The link between the main boss and a lead, right now.
export function leadFlow(agent: AgentView, now: number): Flow {
  if (recent(agent.lastReport, now)) return 'up';
  if (recent(agent.lastOrder, now)) return 'down';
  return working(agent) || helpersWork(agent) ? 'active' : 'idle';
}

// The link between a lead and one of its helpers, right now.
export function helperFlow(helper: HelperView, now: number): Flow {
  if (helper.status !== 'working')
    return recent(helper.endedAt, now) ? 'up' : 'idle';
  return recent(helper.startedAt, now) ? 'down' : 'active';
}

// The model a lead runs on: its own, else the default picked in Settings,
// else the one its session reports (Claude Code's own default).
export function leadModel(
  lead: AgentView,
  defaultModel: string | undefined,
): string | undefined {
  return lead.model ?? defaultModel ?? lead.activeModel;
}

function link(x1: number, y1: number, x2: number, y2: number): string {
  const mid = (y1 + y2) / 2;
  return `M ${x1} ${y1} C ${x1} ${mid}, ${x2} ${mid}, ${x2} ${y2}`;
}

const STATUS: Record<AgentView['status'], string> = {
  starting: 'Starting',
  working: 'Working',
  idle: 'Done, waiting',
  stopped: 'Stopped',
  error: 'Stopped by an error',
};

const HELPER_STATUS: Record<HelperView['status'], string> = {
  working: 'Working',
  done: 'Done',
  failed: 'Failed',
  stopped: 'Stopped',
};

// A lead's banner: what it is on right now. Waiting for your OK first,
// then its latest tool call or words while it works, else its status.
export function leadBanner(lead: AgentView): string {
  if (lead.approvals.length > 0) return 'Needs your OK';
  const now = workingOn(lead);
  if (now) return now;
  if (lead.status === 'idle' && helpersWork(lead)) return 'Waiting for helpers';
  return STATUS[lead.status];
}

// A helper's banner, under its description: its last tool while it works,
// else how it ended.
export function helperBanner(helper: HelperView): string {
  if (helper.status !== 'working') return HELPER_STATUS[helper.status];
  return helper.lastTool ? `Working · ${helper.lastTool}` : 'Working';
}

export function FlowView({
  agents,
  projects,
  orchestratorBusy,
  orchestratorTurn,
  target,
  onTarget,
  availableModels,
  defaultModel,
  defaultEffort,
  now: fixedNow,
}: {
  agents: AgentView[];
  projects: ProjectInfo[];
  orchestratorBusy: boolean;
  orchestratorTurn?: 'user' | 'report';
  target?: ChatTarget;
  onTarget: (target: ChatTarget | undefined) => void;
  // For the picked lead's card, as in the cards grid.
  availableModels: ModelOption[];
  defaultModel?: string;
  defaultEffort?: EffortLevel;
  // For tests: a fixed clock.
  now?: number;
}) {
  // A clock, so links stop moving when a hand-off is over.
  const [clock, setClock] = useState(() => Date.now());
  useEffect(() => {
    if (fixedNow !== undefined) return;
    const timer = setInterval(() => setClock(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [fixedNow]);
  const now = fixedNow ?? clock;

  // Leads in the order of the sidebar (chats first, then projects).
  const order = (name: string) => {
    const i = projects.findIndex((p) => p.name === name);
    const chat = projects[i]?.chat ? 0 : 1;
    return chat * 1000 + (i < 0 ? 999 : i);
  };
  const leads = [...agents].sort(
    (a, b) => order(a.project) - order(b.project) || a.startedAt - b.startedAt,
  );
  const isChat = (name: string) =>
    Boolean(projects.find((p) => p.name === name)?.chat);

  // The leads whose helpers are all shown ("+N more" pressed).
  const [unfolded, setUnfolded] = useState<ReadonlySet<string>>(new Set());
  const toggleHelpers = (id: string) =>
    setUnfolded((was) => {
      const next = new Set(was);
      if (!next.delete(id)) next.add(id);
      return next;
    });

  const columns = Math.max(2, leads.length);
  const width = columns * COL;
  const center = width / 2;
  const helpersPer = leads.map((lead) =>
    shownHelpers(lead, unfolded.has(lead.id), now),
  );
  // A row for the toggle, under a lead that has helpers out of sight (or
  // all shown, to fold them again).
  const hasToggle = (i: number) =>
    helpersPer[i].more > 0 ||
    (unfolded.has(leads[i].id) && helpersPer[i].shown.length > 1);
  const deepest = Math.max(
    0,
    ...helpersPer.map((h, i) => h.shown.length + (hasToggle(i) ? 1 : 0)),
  );
  const height =
    leads.length === 0
      ? ROW.lead + 40
      : deepest === 0
        ? ROW.lead + LEAD_H + 16
        : ROW.helper + deepest * HELPER_STEP;

  const youFlow: Flow = !orchestratorBusy
    ? 'idle'
    : orchestratorTurn === 'report'
      ? 'up'
      : 'down';
  const leadX = (i: number) => COL * (i + 0.5);
  const atHome = !target;
  const targetAgentId = target && 'agent' in target ? target.agent : undefined;

  // The lead picked (a click on it or on one of its helpers, or the agent
  // the chat talks to): ringed, with its card shown. Kept here, not only in
  // the chat target, because a stopped lead can never be the target.
  const talkingTo = agentForTarget(agents, target)?.id;
  const [viewedId, setViewedId] = useState(talkingTo);
  const targetKey = !target
    ? ''
    : 'agent' in target
      ? `agent:${target.agent}`
      : `project:${target.project}`;
  useEffect(() => {
    setViewedId((id) => nextViewed(id, agents, target));
    // Only when the chat target, or the agent it points at, changes.
  }, [targetKey, talkingTo]);
  const picked = agents.find((a) => a.id === viewedId);

  // A click on a lead brings its card into view: in a narrow window the
  // card sits under the Flow, maybe below the bottom of the window.
  const panelRef = useRef<HTMLElement>(null);
  const [picks, setPicks] = useState(0);
  useEffect(() => {
    if (picks > 0) panelRef.current?.scrollIntoView?.({ block: 'nearest' });
  }, [picks]);

  // A click on a node shows a lead's card (a helper picks its lead), or
  // the main boss's; it never changes whom the chat talks to.
  const [bossPicked, setBossPicked] = useState(false);
  const pick = (agentId: string | undefined) => {
    setViewedId(agentId);
    setBossPicked(!agentId);
    setPicks((n) => n + 1);
  };

  return (
    <div className="flow-layout">
      <div className="flow" data-testid="flow-view">
        <svg
          className="flow-svg"
          viewBox={`0 0 ${width} ${height}`}
          width={width}
          height={height}
          role="group"
          aria-label="Who works for whom: you, the main boss, the mini bosses and their helpers"
        >
          <path
            className={`flow-link flow-link--${youFlow}`}
            d={link(center, ROW.you + 40, center, ROW.boss)}
            data-testid="flow-link-you"
            data-flow={youFlow}
          />
          {leads.map((lead, i) => {
            const flow = leadFlow(lead, now);
            return (
              <path
                key={`link-${lead.id}`}
                className={`flow-link flow-link--${flow}`}
                d={link(center, ROW.boss + NODE_H, leadX(i), ROW.lead)}
                data-testid={`flow-link-${lead.id}`}
                data-flow={flow}
              />
            );
          })}
          {leads.flatMap((lead, i) => {
            const rail = leadX(i) + HELPER_SHIFT - HELPER_W / 2 - 12;
            const links = helpersPer[i].shown.map((helper, j) => {
              const mid = ROW.helper + j * HELPER_STEP + (NODE_H - 6) / 2;
              return {
                helper,
                flow: helperFlow(helper, now),
                d: `M ${rail} ${ROW.lead + LEAD_H} L ${rail} ${mid} L ${rail + 12} ${mid}`,
              };
            });
            // Moving links drawn last, over the shared rail.
            links.sort(
              (a, b) => Number(a.flow !== 'idle') - Number(b.flow !== 'idle'),
            );
            return links.map(({ helper, flow, d }) => (
              <path
                key={`link-${lead.id}-${helper.id}`}
                className={`flow-link flow-link--helper flow-link--${flow}`}
                d={d}
                data-testid={`flow-link-${lead.id}-${helper.id}`}
                data-flow={flow}
              />
            ));
          })}

          <Node x={center} y={ROW.you} height={40} kind="you">
            <span className="flow-you">You</span>
          </Node>

          <Node
            x={center}
            y={ROW.boss}
            kind="boss"
            active={orchestratorBusy}
            selected={atHome}
            picks={null}
            onPick={pick}
            testId="flow-node-boss"
            label="Main boss: show how to talk to it"
          >
            <Avatar
              id="orchestrator"
              boss
              size={30}
              state={orchestratorBusy ? 'working' : 'idle'}
              title="Main boss"
            />
            <span className="flow-text">
              <span className="flow-name">Main boss</span>
              <span className="flow-sub">
                {!orchestratorBusy
                  ? 'Orchestrator · idle'
                  : orchestratorTurn === 'report'
                    ? 'Telling you a report'
                    : 'Working on what you said'}
              </span>
            </span>
          </Node>

          {leads.map((lead, i) => (
            <Node
              key={lead.id}
              x={leadX(i)}
              y={ROW.lead}
              height={LEAD_H}
              kind="lead"
              active={working(lead) || helpersWork(lead)}
              waiting={lead.approvals.length > 0}
              stopped={lead.status === 'stopped' || lead.status === 'error'}
              selected={picked?.id === lead.id}
              picks={lead.id}
              onPick={pick}
              testId={`flow-node-${lead.id}`}
              label={`Show ${lead.name}, the ${MINI_BOSS} of ${lead.project}. ${leadBanner(lead)}. Mode: ${MODE_NAME[lead.mode]}. Model: ${modelDisplayName(availableModels, leadModel(lead, defaultModel))}`}
            >
              <Avatar
                id={lead.id}
                size={30}
                state={avatarState(lead)}
                title={lead.name}
              />
              <span className="flow-text">
                <span
                  className="flow-name"
                  title={`${lead.name} · ${MINI_BOSS}`}
                >
                  {lead.name}
                  <span className="agent-role"> · {MINI_BOSS}</span>
                </span>
                <span className="flow-project">
                  {isChat(lead.project)
                    ? `${lead.project} · chat`
                    : lead.project}
                </span>
                <span
                  className="flow-sub flow-now"
                  title={leadBanner(lead)}
                  data-testid={`flow-now-${lead.id}`}
                >
                  {leadBanner(lead)}
                </span>
                <span className="flow-meta">
                  <span
                    className={`flow-mode${lead.mode === 'bypass' ? ' flow-mode--bypass' : ''}`}
                    data-testid={`flow-mode-${lead.id}`}
                  >
                    {MODE_NAME[lead.mode]}
                  </span>
                  <span
                    className="flow-model"
                    data-testid={`flow-model-${lead.id}`}
                  >
                    {modelDisplayName(
                      availableModels,
                      leadModel(lead, defaultModel),
                    )}
                  </span>
                </span>
              </span>
            </Node>
          ))}

          {leads.map((lead, i) => (
            <g key={`helpers-${lead.id}`}>
              {helpersPer[i].shown.map((helper, j) => (
                <Node
                  key={helper.id}
                  x={leadX(i) + HELPER_SHIFT}
                  y={ROW.helper + j * HELPER_STEP}
                  height={NODE_H - 6}
                  kind="helper"
                  active={helper.status === 'working'}
                  stopped={
                    helper.status !== 'working' && helper.status !== 'done'
                  }
                  picks={lead.id}
                  onPick={pick}
                  testId={`flow-node-${lead.id}-${helper.id}`}
                  label={`${lead.name}'s helper: ${helper.description}. ${helperBanner(helper)}`}
                >
                  <span className="flow-dot" aria-hidden="true" />
                  <span className="flow-text">
                    <span
                      className="flow-name flow-name--helper"
                      title={helper.description}
                    >
                      {helper.description}
                    </span>
                    <span
                      className="flow-sub flow-now"
                      title={helper.summary ?? helperBanner(helper)}
                      data-testid={`flow-now-${lead.id}-${helper.id}`}
                    >
                      {helperBanner(helper)}
                    </span>
                  </span>
                </Node>
              ))}
              {hasToggle(i) && (
                <foreignObject
                  x={leadX(i) + HELPER_SHIFT - HELPER_W / 2}
                  y={ROW.helper + helpersPer[i].shown.length * HELPER_STEP}
                  width={HELPER_W}
                  height={28}
                >
                  <button
                    type="button"
                    className="flow-more-btn"
                    onClick={() => toggleHelpers(lead.id)}
                    aria-expanded={unfolded.has(lead.id)}
                    data-testid={`flow-more-${lead.id}`}
                  >
                    {unfolded.has(lead.id)
                      ? 'Show less'
                      : moreLabel(helpersPer[i].more, helpersPer[i].finished)}
                  </button>
                </foreignObject>
              )}
            </g>
          ))}

          {leads.length === 0 && (
            <text
              className="flow-more"
              x={center}
              y={ROW.lead + 20}
              textAnchor="middle"
            >
              No mini bosses yet: ask the main boss, or pick a project or chat.
            </text>
          )}
        </svg>
      </div>

      {(leads.length > 0 || bossPicked) && (
        <section
          ref={panelRef}
          className="flow-panel"
          aria-label="The picked mini boss"
          data-testid="flow-panel"
        >
          {bossPicked && !picked ? (
            <div className="flow-boss-panel" data-testid="flow-boss-panel">
              <p className="flow-note">
                The main boss (the orchestrator) hands work to the mini bosses.
              </p>
              {atHome ? (
                <p className="flow-note">You're talking to it.</p>
              ) : (
                <button
                  type="button"
                  className="target-toggle"
                  onClick={() => onTarget(undefined)}
                  data-testid="talk-to-boss"
                >
                  Talk to the main boss
                </button>
              )}
            </div>
          ) : picked ? (
            <>
              {(picked.helpers?.length ?? 0) > 0 && (
                <p className="flow-note">
                  Its helpers run in {picked.name}’s mode too.
                </p>
              )}
              {/* Keyed by the agent, so a Bypass confirm opened for one lead
                  can never be clicked through for another. */}
              <AgentCard
                key={picked.id}
                agent={picked}
                targeted={targetAgentId === picked.id}
                availableModels={availableModels}
                defaultModel={defaultModel}
                defaultEffort={defaultEffort}
                inFlow
              />
            </>
          ) : (
            <p className="flow-note">
              Pick a mini boss to see and change its mode, model and approvals.
            </p>
          )}
        </section>
      )}
    </div>
  );
}

function Node({
  x,
  y,
  height = NODE_H,
  kind,
  active = false,
  waiting = false,
  stopped = false,
  selected = false,
  picks,
  onPick,
  testId,
  label,
  children,
}: {
  x: number;
  y: number;
  height?: number;
  kind: 'you' | 'boss' | 'lead' | 'helper';
  active?: boolean;
  waiting?: boolean;
  stopped?: boolean;
  selected?: boolean;
  // The lead a click picks (null: Home); none, it's not a button.
  picks?: string | null;
  onPick?: (agentId: string | undefined) => void;
  testId?: string;
  label?: string;
  children: React.ReactNode;
}) {
  const width = kind === 'you' ? 96 : kind === 'helper' ? HELPER_W : NODE_W;
  const classes = [
    'flow-node',
    `flow-node--${kind}`,
    active ? 'flow-node--active' : '',
    waiting ? 'flow-node--waiting' : '',
    stopped ? 'flow-node--stopped' : '',
    selected ? 'flow-node--selected' : '',
  ]
    .filter(Boolean)
    .join(' ');
  return (
    <foreignObject x={x - width / 2} y={y} width={width} height={height}>
      {picks !== undefined && onPick ? (
        <button
          type="button"
          className={classes}
          onClick={() => onPick(picks ?? undefined)}
          aria-label={label}
          aria-current={selected ? 'true' : undefined}
          data-testid={testId}
          data-picks={picks ?? undefined}
        >
          {children}
        </button>
      ) : (
        <div className={classes} data-testid={testId}>
          {children}
        </div>
      )}
    </foreignObject>
  );
}
