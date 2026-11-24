import type { AgentView, ProjectInfo } from '../shared/types';
import { Avatar, avatarState } from './Avatar';
import { FolderIcon, PlusIcon } from './icons';

const isLive = (a: AgentView) => a.status !== 'stopped' && a.status !== 'error';

// The Projects view at Home: a tile per project with its bots, and Add
// project. Picking a tile talks to that project.
export function ProjectTiles({
  projects,
  agents,
  onPick,
}: {
  projects: ProjectInfo[];
  agents: AgentView[];
  onPick: (name: string) => void;
}) {
  return (
    <div className="project-tiles" data-testid="project-tiles">
      {projects.map((project) => {
        const own = agents.filter((a) => a.project === project.name);
        const live = own.filter(isLive);
        return (
          <button
            key={project.name}
            type="button"
            className="project-tile"
            disabled={project.missing}
            onClick={() => onPick(project.name)}
            data-testid={`project-tile-${project.name}`}
          >
            <span className="project-tile-head">
              <FolderIcon size={16} />
              <span className="project-tile-name">{project.name}</span>
            </span>
            <code className="project-tile-path">{project.path}</code>
            <span className="project-tile-bots">
              {own.length === 0 ? (
                <span className="project-tile-empty">
                  {project.missing ? 'Folder missing' : 'No agents yet'}
                </span>
              ) : (
                own
                  .slice(-6)
                  .map((a) => (
                    <Avatar
                      key={a.id}
                      id={a.id}
                      state={avatarState(a)}
                      size={26}
                      title={a.name}
                    />
                  ))
              )}
            </span>
            {live.length > 0 && (
              <span className="project-tile-count">{live.length} running</span>
            )}
          </button>
        );
      })}
      <button
        type="button"
        className="project-tile project-tile-add"
        onClick={async () => {
          const problem = await window.api.addProject();
          if (problem) window.alert(problem);
        }}
        data-testid="project-tile-add"
      >
        <PlusIcon size={18} />
        <span>Add project</span>
      </button>
    </div>
  );
}
