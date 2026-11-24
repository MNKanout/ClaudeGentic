import { useState } from 'react';
import type {
  AgentView,
  AuthState,
  ChatTarget,
  ProjectInfo,
} from '../shared/types';
import { Avatar, avatarState } from './Avatar';
import {
  ChevronRightIcon,
  FolderIcon,
  HomeIcon,
  MessageIcon,
  PlusIcon,
  PuzzleIcon,
  SettingsIcon,
  WaveformIcon,
  XIcon,
} from './icons';

const isActiveAgent = (agent: AgentView) =>
  agent.status === 'working' || agent.status === 'starting';

const isStopped = (agent: AgentView) =>
  agent.status === 'stopped' || agent.status === 'error';

// Home (the orchestrator), then the chats (agents not tied to a project, in
// folders the app made, for a plugin or anything), then each project the
// user added. Each folds open to show its agents. Clicking one, or a running
// agent, makes the chat box talk to it; Home goes back to the orchestrator.
export function Sidebar({
  auth,
  projects,
  agents,
  target,
  onTarget,
  showSettings,
  onToggleSettings,
  pluginsOpen = false,
  onOpenPlugins,
  collapsed = false,
}: {
  auth: AuthState;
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
}) {
  // Folded projects, by name. A project starts open.
  const [folded, setFolded] = useState<Set<string>>(new Set());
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
                return (
                  <button
                    key={agent.id}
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
                      <span className="nav-agent-name">{agent.name}</span>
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
      <div className="sidebar-brand">
        <div className="brand-row">
          <span className="brand-mark" aria-hidden="true">
            <WaveformIcon size={16} />
          </span>
          <span className="brand-title">Voice Orchestrator</span>
        </div>
        <div className="brand-provider">
          <span className="provider-chip">Claude</span>
          {auth.plan && <span className="plan-chip">{auth.plan}</span>}
        </div>
      </div>

      <div className="sidebar-nav">
        <button
          type="button"
          className={`nav-item${atHome ? ' active' : ''}`}
          aria-current={atHome ? 'page' : undefined}
          onClick={() => onTarget(undefined)}
          title="Talk to the orchestrator"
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
      </footer>
    </aside>
  );
}
