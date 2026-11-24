import type { AgentView, AuthState, Provider } from '../shared/types';
import { FolderIcon, LayersIcon, SettingsIcon, WaveformIcon } from './icons';

const PROVIDER_CHIP: Record<Provider, string> = {
  claude: 'Claude',
  antigravity: 'Google Antigravity',
};

const isActiveAgent = (agent: AgentView) =>
  agent.status === 'working' || agent.status === 'starting';

export function allProjectNames(
  projects: string[],
  agents: AgentView[],
): string[] {
  const seen = new Set(projects);
  const extra: string[] = [];
  for (const agent of agents) {
    if (agent.project && !seen.has(agent.project)) {
      seen.add(agent.project);
      extra.push(agent.project);
    }
  }
  return [...projects, ...extra];
}

export function Sidebar({
  auth,
  projects,
  agents,
  selectedProject,
  onSelectProject,
  workspace,
  showSettings,
  onToggleSettings,
}: {
  auth: AuthState;
  projects: string[];
  agents: AgentView[];
  selectedProject: string | null;
  onSelectProject: (project: string | null) => void;
  workspace: string;
  showSettings: boolean;
  onToggleSettings: () => void;
}) {
  const provider = auth.provider ?? 'claude';
  const projectList = allProjectNames(projects, agents);
  const totalActive = agents.filter(isActiveAgent).length;
  const anyApproval = agents.some((a) => a.approvals.length > 0);

  return (
    <aside className="sidebar" aria-label="Workspace navigation">
      <div className="sidebar-brand">
        <div className="brand-row">
          <span className="brand-mark" aria-hidden="true">
            <WaveformIcon size={16} />
          </span>
          <span className="brand-title">Voice Orchestrator</span>
        </div>
        <div className="brand-provider">
          <span className="provider-chip">{PROVIDER_CHIP[provider]}</span>
          {auth.plan && <span className="plan-chip">{auth.plan}</span>}
        </div>
      </div>

      <div className="sidebar-nav">
        <button
          type="button"
          className={`nav-item${selectedProject === null ? ' active' : ''}`}
          aria-current={selectedProject === null ? 'page' : undefined}
          onClick={() => onSelectProject(null)}
          data-testid="nav-all-projects"
        >
          <span className="nav-item-main">
            <LayersIcon size={14} className="nav-icon" />
            <span className="nav-label">All Projects</span>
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

        <div className="nav-section-header">Projects</div>

        <div className="nav-projects">
          {projectList.length === 0 ? (
            <p className="nav-empty">No project folders</p>
          ) : (
            projectList.map((project) => {
              const projectAgents = agents.filter((a) => a.project === project);
              const activeCount = projectAgents.filter(isActiveAgent).length;
              const needsApproval = projectAgents.some(
                (a) => a.approvals.length > 0,
              );
              const selected = selectedProject === project;
              return (
                <button
                  key={project}
                  type="button"
                  className={`nav-item${selected ? ' active' : ''}`}
                  aria-current={selected ? 'page' : undefined}
                  onClick={() => onSelectProject(project)}
                  title={project}
                  data-testid={`nav-project-${project}`}
                >
                  <span className="nav-item-main">
                    <FolderIcon size={14} className="nav-icon" />
                    <span className="nav-label">{project}</span>
                  </span>
                  <span className="nav-meta">
                    {needsApproval && (
                      <span
                        className="approval-dot"
                        title="Pending approval"
                        aria-label="Pending approval"
                      />
                    )}
                    {activeCount > 0 && (
                      <span
                        className="nav-count"
                        title={`${activeCount} active`}
                      >
                        {activeCount}
                      </span>
                    )}
                  </span>
                </button>
              );
            })
          )}
        </div>
      </div>

      <footer className="sidebar-footer">
        {workspace && (
          <div className="workspace-chip" title={workspace}>
            <span className="workspace-label">Workspace</span>
            <code className="workspace-path">{workspace}</code>
          </div>
        )}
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
