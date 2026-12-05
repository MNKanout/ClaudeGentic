import { UsageMeters } from './UsageMeters';
import {
  type MouseEvent,
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import type {
  AgentView,
  ApprovalView,
  Backend,
  ChatTarget,
  ProjectInfo,
} from '../shared/types';
import { MINI_BOSS } from '../shared/agentLook';
import { type Shown, allowCounts, nextShown, watchLine } from './approvalGuard';
import { Avatar, avatarState } from './Avatar';
import { BackendSwitch } from './BackendSwitch';
import {
  ChevronRightIcon,
  FolderIcon,
  HomeIcon,
  MessageIcon,
  PlusIcon,
  PuzzleIcon,
  SettingsIcon,
  BrandMark,
  XIcon,
} from './icons';

const isActiveAgent = (agent: AgentView) =>
  agent.status === 'working' || agent.status === 'starting';

const isStopped = (agent: AgentView) =>
  agent.status === 'stopped' || agent.status === 'error';

// "run a shell command" -> "Run a shell command".
const capitalised = (text: string) =>
  text.charAt(0).toUpperCase() + text.slice(1);

// A waiting request in one short line, to answer it without opening the
// agent: what it is and what the agent says it is for (the whole call in
// the tooltip), Allow, Deny, then what the app spotted it may touch, in
// sight under the line, and "+N more" when others wait. The agent's words
// sit in their own quote, apart from the app's: they can't pass for one of
// its warnings. It sits under its agent, or under its folded
// project with the agent's face. Each request gets a line of its own (keyed
// by its id), so the next one never inherits this one's place in the wait,
// or the keyboard focus.
function ApprovalLine({
  agent,
  approval,
  more,
  moreTo,
  showAgent = false,
  onMore,
}: {
  agent: AgentView;
  approval: ApprovalView;
  // How many other requests wait.
  more: number;
  // What clicking "+N more" does, like "show Atlas".
  moreTo: string;
  showAgent?: boolean;
  onMore: () => void;
}) {
  const allowButton = useRef<HTMLButtonElement>(null);
  const shown = useRef<Shown>(undefined);
  // When the window last came into sight or to the front.
  const seenSince = useRef(0);
  // Where Allow is now. A line that just appeared, or moved, starts the
  // wait again (approvalGuard.ts).
  const id = approval.id;
  const measure = useCallback(() => {
    const button = allowButton.current;
    if (!button) return;
    const { left, top } = button.getBoundingClientRect();
    shown.current = nextShown(
      shown.current,
      id,
      { x: left, y: top },
      performance.now(),
    );
  }, [id]);
  // After every render, before it shows.
  useLayoutEffect(measure);
  // And as soon as it moves, or comes into sight, with no render: a scroll,
  // a resize, the sidebar sliding open, the window coming back.
  useLayoutEffect(
    () =>
      watchLine(window, document, measure, () => {
        seenSince.current = performance.now();
      }),
    [measure],
  );

  const kind = approval.kind ?? capitalised(approval.action);
  const tooltip = `${agent.name}: ${kind}${
    approval.purpose ? ` · “${approval.purpose}”` : ''
  }\n\n${approval.full}${approval.extras ? `\nWith ${approval.extras}` : ''}`;
  // Answers exactly the request this line shows. The click stays here: it
  // doesn't pick the agent or fold anything.
  const answer = (event: MouseEvent, allow: boolean) => {
    event.stopPropagation();
    if (allow) {
      // Measure once more: a move nothing reported still starts the wait.
      measure();
      const now = performance.now();
      if (!allowCounts(shown.current, approval.id, now, seenSince.current))
        return;
    }
    window.api.answerApproval(agent.id, approval.id, allow);
  };
  return (
    <>
      <div
        className="nav-approval"
        role="group"
        aria-label={`${agent.name} wants to ${approval.action}`}
        data-testid={`nav-approval-${agent.id}`}
      >
        {showAgent && (
          <Avatar
            id={agent.id}
            state={avatarState(agent)}
            size={14}
            title={agent.name}
          />
        )}
        <span className="nav-approval-text" title={tooltip}>
          {kind}
          {approval.purpose && (
            <>
              {' · '}
              <q className="nav-approval-purpose">{approval.purpose}</q>
            </>
          )}
        </span>
        <button
          ref={allowButton}
          type="button"
          className="nav-approval-allow"
          onClick={(event) => answer(event, true)}
          aria-label={`Allow ${agent.name} to ${approval.action}`}
          data-testid="nav-approval-allow"
        >
          Allow
        </button>
        <button
          type="button"
          className="nav-approval-deny"
          onClick={(event) => answer(event, false)}
          aria-label={`Deny ${agent.name}'s request to ${approval.action}`}
          data-testid="nav-approval-deny"
        >
          Deny
        </button>
      </div>
      {/* Under the line, never in it: Allow must not move (approvalGuard.ts). */}
      {approval.effects?.length ? (
        <p className="nav-approval-effects" data-testid="nav-approval-effects">
          {approval.effects.join(' · ')}
        </p>
      ) : null}
      {more > 0 && (
        <button
          type="button"
          className="nav-approval-more"
          onClick={(event) => {
            event.stopPropagation();
            onMore();
          }}
          aria-label={`+${more} more waiting: ${moreTo}`}
          title={capitalised(moreTo)}
          data-testid="nav-approval-more"
        >
          +{more} more
        </button>
      )}
    </>
  );
}

// Home (the orchestrator), then the chats (agents not tied to a project, in
// folders the app made, for a plugin or anything), then each project the
// user added. Each folds open to show its agents. Clicking one, or a running
// agent, makes the chat box talk to it; Home goes back to the orchestrator.
export function Sidebar({
  backend = 'claude',
  localModel,
  projects,
  agents,
  target,
  onTarget,
  showSettings,
  onToggleSettings,
  pluginsOpen = false,
  onOpenPlugins,
  collapsed = false,
  defaultFolded = [],
  usage,
}: {
  // What everything runs on, and the local model for Local.
  backend?: Backend;
  localModel?: string;
  projects: ProjectInfo[];
  agents: AgentView[];
  target?: ChatTarget;
  onTarget: (target: ChatTarget | undefined) => void;
  showSettings: boolean;
  onToggleSettings: () => void;
  // The Plugins view is showing in the middle of the window.
  pluginsOpen?: boolean;
  onOpenPlugins?: () => void;
  // Folded away: kept, but out of sight and out of the tab order.
  collapsed?: boolean;
  // Projects and chats that start folded (a project starts open).
  defaultFolded?: string[];
  // The meters under Settings.
  usage?: React.ComponentProps<typeof UsageMeters>;
}) {
  // Folded projects, by name.
  const [folded, setFolded] = useState<Set<string>>(
    () => new Set(defaultFolded),
  );
  const [addProblem, setAddProblem] = useState<string>();
  const totalActive = agents.filter(isActiveAgent).length;
  const anyApproval = agents.some((a) => a.approvals.length > 0);
  const atHome = !target && !pluginsOpen;

  const toggleFold = (name: string) =>
    setFolded((prev) => {
      const next = new Set(prev);
      if (next.has(name)) next.delete(name);
      else next.add(name);
      return next;
    });

  const addProject = async () => setAddProblem(await window.api.addProject());

  // New chat: a menu of the plugins agents may use, and "without a plugin".
  const [chatMenu, setChatMenu] = useState<
    { id: string; name: string; label: string }[] | undefined
  >();
  const [chatProblem, setChatProblem] = useState<string>();
  const openChatMenu = () => {
    if (chatMenu) {
      setChatMenu(undefined);
      return;
    }
    setChatProblem(undefined);
    window.api
      .listPlugins()
      .then((inventory) =>
        setChatMenu(
          inventory.plugins
            .filter((p) => p.access === 'allowed')
            .map((p) => ({ id: p.id, name: p.name, label: p.displayName })),
        ),
      )
      .catch(() => setChatMenu([]));
  };
  const newChat = async (plugin: string | null) => {
    setChatMenu(undefined);
    const result = await window.api.addChat(plugin);
    if ('error' in result) setChatProblem(result.error);
    else {
      setChatProblem(undefined);
      onTarget({ project: result.name });
    }
  };

  const removeProject = (project: ProjectInfo, running: number) => {
    const kept = project.chat
      ? 'Its conversation is deleted; its folder and files are kept.'
      : 'The folder itself is not touched.';
    const question = running
      ? `Remove ${project.name}? Its ${running} running agent${running === 1 ? '' : 's'} will stop. ${kept}`
      : `Remove ${project.name} from the list? ${kept}`;
    if (window.confirm(question)) window.api.removeProject(project.name);
  };

  const chats = projects.filter((p) => p.chat);
  const folders = projects.filter((p) => !p.chat);

  // One project or chat, with its agents underneath.
  const entry = (project: ProjectInfo) => {
    const projectAgents = agents.filter((a) => a.project === project.name);
    const running = projectAgents.filter((a) => !isStopped(a));
    const activeCount = projectAgents.filter(isActiveAgent).length;
    const needsApproval = projectAgents.some((a) => a.approvals.length > 0);
    const open = !folded.has(project.name);
    // Folded, its agents' lines are out of sight: the oldest waiting request
    // shows under the row instead. None while the sidebar itself is folded,
    // so unfolding it counts as the line appearing.
    const waiting = projectAgents.flatMap((agent) =>
      agent.approvals.map((approval) => ({ agent, approval })),
    );
    const firstWaiting =
      open || collapsed
        ? undefined
        : waiting.reduce<(typeof waiting)[number] | undefined>(
            (oldest, w) =>
              !oldest || w.approval.time < oldest.approval.time ? w : oldest,
            undefined,
          );
    const selected =
      !!target && 'project' in target && target.project === project.name;
    return (
      <div
        key={project.name}
        className="nav-project"
        data-testid={`nav-project-${project.name}`}
      >
        <div className={`nav-item nav-project-row${selected ? ' active' : ''}`}>
          <button
            type="button"
            className={`nav-fold${open ? ' open' : ''}`}
            onClick={() => toggleFold(project.name)}
            aria-expanded={open}
            aria-label={open ? `Fold ${project.name}` : `Open ${project.name}`}
            data-testid={`fold-${project.name}`}
          >
            <ChevronRightIcon size={14} strokeWidth={2.25} />
          </button>
          <button
            type="button"
            className="nav-project-main"
            aria-current={selected ? 'page' : undefined}
            disabled={project.missing}
            onClick={() => onTarget({ project: project.name })}
            title={
              project.missing
                ? `${project.path} is missing`
                : `Talk to ${project.name} (${project.path})`
            }
            data-testid={`target-project-${project.name}`}
          >
            {project.chat ? (
              <MessageIcon size={14} className="nav-icon" />
            ) : (
              <FolderIcon size={14} className="nav-icon" />
            )}
            <span className="nav-label">{project.name}</span>
          </button>
          <span className="nav-meta">
            {needsApproval && (
              <span
                className="approval-dot"
                title="Pending approval"
                aria-label="Pending approval"
              />
            )}
            {activeCount > 0 && (
              <span className="nav-count" title={`${activeCount} active`}>
                {activeCount}
              </span>
            )}
            <button
              type="button"
              className="nav-remove"
              onClick={() => removeProject(project, running.length)}
              aria-label={`Remove ${project.name}`}
              title={project.chat ? 'Remove chat' : 'Remove project'}
              data-testid={`remove-project-${project.name}`}
            >
              <XIcon size={12} />
            </button>
          </span>
        </div>
        {firstWaiting && (
          <div className="nav-approval-folded">
            <ApprovalLine
              key={firstWaiting.approval.id}
              agent={firstWaiting.agent}
              approval={firstWaiting.approval}
              more={waiting.length - 1}
              // The others may be other agents' requests: open the project,
              // so each waiting agent's own line shows.
              moreTo={`open ${project.name}`}
              showAgent
              onMore={() => toggleFold(project.name)}
            />
          </div>
        )}
        {open && (
          <div className="nav-agents">
            {projectAgents.length === 0 ? (
              <p className="nav-agents-empty">
                No agents yet. Pick the {project.chat ? 'chat' : 'project'} and
                say what to do.
              </p>
            ) : (
              projectAgents.map((agent) => {
                const agentSelected =
                  !!target && 'agent' in target && target.agent === agent.id;
                const stopped = isStopped(agent);
                const oldest = collapsed ? undefined : agent.approvals[0];
                return (
                  <div key={agent.id} className="nav-agent-entry">
                    <button
                      type="button"
                      className={`nav-agent${agentSelected ? ' active' : ''}${stopped ? ' stopped' : ''}`}
                      aria-current={agentSelected ? 'page' : undefined}
                      disabled={stopped}
                      onClick={() => onTarget({ agent: agent.id })}
                      title={agent.task}
                      data-testid={`nav-agent-${agent.id}`}
                    >
                      <Avatar
                        id={agent.id}
                        state={avatarState(agent)}
                        size={18}
                        title={agent.name}
                      />
                      <span className="nav-label">
                        <span className="nav-agent-name">
                          {agent.name}
                          <span className="agent-role"> · {MINI_BOSS}</span>
                        </span>
                        {agent.task && (
                          <span className="nav-agent-task">{agent.task}</span>
                        )}
                      </span>
                      {agent.approvals.length > 0 && (
                        <span
                          className="approval-dot"
                          title="Pending approval"
                          aria-label="Pending approval"
                        />
                      )}
                    </button>
                    {oldest && (
                      <ApprovalLine
                        key={oldest.id}
                        agent={agent}
                        approval={oldest}
                        more={agent.approvals.length - 1}
                        moreTo={`show ${agent.name}`}
                        onMore={() => onTarget({ agent: agent.id })}
                      />
                    )}
                  </div>
                );
              })
            )}
          </div>
        )}
      </div>
    );
  };

  return (
    <aside className="sidebar" aria-label="Projects" inert={collapsed}>
      <div className="sidebar-brand top-bar">
        <div className="brand-row">
          <span className="brand-mark" aria-hidden="true">
            <BrandMark size={18} />
          </span>
          <span className="brand-title">ClaudeGentic</span>
        </div>
      </div>
      <div className="brand-provider">
        <BackendSwitch backend={backend} localModel={localModel} />
      </div>

      <div className="sidebar-nav">
        <button
          type="button"
          className={`nav-item${atHome ? ' active' : ''}`}
          aria-current={atHome ? 'page' : undefined}
          onClick={() => onTarget(undefined)}
          title="Talk to the main boss"
          data-testid="nav-home"
        >
          <span className="nav-item-main">
            <HomeIcon size={14} className="nav-icon" />
            <span className="nav-label">Home</span>
          </span>
          <span className="nav-meta">
            {anyApproval && (
              <span
                className="approval-dot"
                title="Pending approval"
                aria-label="Pending approval"
              />
            )}
            {totalActive > 0 && (
              <span className="nav-count" title={`${totalActive} active`}>
                {totalActive}
              </span>
            )}
          </span>
        </button>
        {onOpenPlugins && (
          <button
            type="button"
            className={`nav-item${pluginsOpen ? ' active' : ''}`}
            aria-current={pluginsOpen ? 'page' : undefined}
            onClick={onOpenPlugins}
            title="Your Claude Code plugins and tools"
            data-testid="nav-plugins"
          >
            <span className="nav-item-main">
              <PuzzleIcon size={14} className="nav-icon" />
              <span className="nav-label">Plugins</span>
            </span>
          </button>
        )}

        <div className="nav-section-header">
          <span>Chats</span>
          <button
            type="button"
            className={`nav-add${chatMenu ? ' active' : ''}`}
            onClick={openChatMenu}
            aria-label="New chat"
            aria-expanded={Boolean(chatMenu)}
            title="New chat"
            data-testid="add-chat"
          >
            <PlusIcon size={15} strokeWidth={2.25} />
          </button>
        </div>
        {chatMenu && (
          <div className="nav-menu" role="menu" data-testid="new-chat-menu">
            {chatMenu.map((p) => (
              <button
                key={p.id}
                type="button"
                role="menuitem"
                className="nav-menu-item"
                onClick={() => void newChat(p.id)}
                data-testid={`new-chat-${p.name}`}
              >
                <PuzzleIcon size={13} className="nav-icon" />
                <span>{p.label}</span>
              </button>
            ))}
            <button
              type="button"
              role="menuitem"
              className="nav-menu-item"
              onClick={() => void newChat(null)}
              data-testid="new-chat-plain"
            >
              <MessageIcon size={13} className="nav-icon" />
              <span>Without a plugin</span>
            </button>
            {chatMenu.length === 0 && (
              <p className="nav-menu-note">
                Turn a plugin on in Plugins to start a chat for it.
              </p>
            )}
          </div>
        )}
        {chatProblem && (
          <p className="nav-problem" role="alert" data-testid="chat-problem">
            {chatProblem}
          </p>
        )}
        {chats.length > 0 && (
          <div className="nav-projects" data-testid="nav-chats">
            {chats.map(entry)}
          </div>
        )}

        <div className="nav-section-header">
          <span>Projects</span>
          <button
            type="button"
            className="nav-add"
            onClick={() => void addProject()}
            aria-label="Add project"
            title="Add project"
            data-testid="add-project"
          >
            <PlusIcon size={15} strokeWidth={2.25} />
          </button>
        </div>
        {addProblem && (
          <p className="nav-problem" role="alert" data-testid="add-problem">
            {addProblem}
          </p>
        )}

        <div className="nav-projects">
          {folders.length === 0 ? (
            <button
              type="button"
              className="nav-empty"
              onClick={() => void addProject()}
              data-testid="add-first-project"
            >
              Add a project folder to start
            </button>
          ) : (
            folders.map(entry)
          )}
        </div>
      </div>

      <footer className="sidebar-footer">
        <button
          type="button"
          className={`settings-nav-btn${showSettings ? ' active' : ''}`}
          onClick={onToggleSettings}
          aria-expanded={showSettings}
          data-testid="settings-toggle"
        >
          <SettingsIcon size={15} />
          <span>Settings</span>
        </button>
        {usage && <UsageMeters {...usage} />}
      </footer>
    </aside>
  );
}
