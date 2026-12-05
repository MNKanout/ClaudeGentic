// The projects the user added: folders anywhere on the Mac, each its own
// locked folder for agents. Names come from the folder (its basename), with
// the parent folder added when two share a name ("api (work)").
import { readFileSync, realpathSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AgentView, ChatTarget, ProjectInfo } from '../shared/types';
import type { StartOptions } from './agentManager';
import { chatFolder } from './chats';
import { configDir } from './config';
import { LINES, checkWorkspace } from './permissions';

export type ProjectSetting = {
  path: string;
  permissionMode?: string;
  // Its lead runs on this local model (LM Studio) instead of the Max plan.
  localModel?: string;
  // A chat (chats.ts): a folder the app made, its name and its plugin.
  chat?: true;
  name?: string;
  plugin?: string;
};

// Names for the projects, in the order they were added. A folder that is
// gone (deleted, or a disk that isn't attached) is still listed, as missing,
// so the user sees it and can remove it.
export function projectList(settings: ProjectSetting[]): ProjectInfo[] {
  const bases = settings.map((p) =>
    p.chat && p.name ? p.name : path.basename(p.path),
  );
  return settings.map((p, i) => {
    const base = bases[i];
    const clash = bases.some(
      (other, j) => j !== i && other.toLowerCase() === base.toLowerCase(),
    );
    const parent = p.chat ? 'chat' : path.basename(path.dirname(p.path));
    return {
      name: clash ? `${base} (${parent})` : base,
      path: p.path,
      missing: !isFolder(p.path),
      ...(p.chat ? { chat: true as const } : {}),
      ...(p.chat && p.plugin ? { plugin: p.plugin } : {}),
    };
  });
}

// The project the model or the user named, case-insensitively.
export function findProject(
  projects: ProjectInfo[],
  name: string,
): ProjectInfo | undefined {
  const wanted = name.trim().toLowerCase();
  return projects.find((p) => p.name.toLowerCase() === wanted);
}

// Why a folder can't be a project (undefined: it can). Agents can reach
// everything in it, so the same rules as before apply: not the home folder
// or a folder that holds it, and not in or around the app's own folder,
// ~/.claude or ~/.gemini. Also not a project that is already added.
export function checkProjectFolder(
  dir: string,
  existing: ProjectSetting[],
  home = os.homedir(),
  appDir = configDir(home),
): string | undefined {
  const problem = checkWorkspace(dir, home, appDir);
  if (problem) return problem.replace('such as ~/dev', 'such as one project');
  const real = realOrSelf(dir);
  if (existing.some((p) => realOrSelf(p.path) === real))
    return `${dir} is already a project.`;
  return undefined;
}

// The folder an agent may run in for this project, checked again at every
// start: the folder must still exist and still be allowed (it may have been
// replaced by a link to somewhere else since it was added).
export function projectFolder(
  project: ProjectInfo,
  home = os.homedir(),
): string {
  // A chat's folder: only the one the app made for it (chats.ts).
  if (project.chat) return chatFolder(project.path);
  const problem = checkWorkspace(project.path, home);
  if (problem)
    throw new Error(`The project ${project.name} can't be used: ${problem}`);
  return realpathSync(project.path);
}

// The folder the code view may read for a project the user added, by its
// exact name: the same lock re-check as an agent's folder, so a folder that
// stopped being safe (replaced by a link to home, say) isn't shown either.
export function codeViewRoot(
  projects: ProjectInfo[],
  name: unknown,
  home = os.homedir(),
): string {
  const project =
    typeof name === 'string'
      ? projects.find((p) => p.name === name && !p.missing)
      : undefined;
  if (!project) throw new Error('No such project.');
  return projectFolder(project, home);
}

type AgentsLike = {
  list(): AgentView[];
  isRunning(id: string): boolean;
  send(id: string, text: string, fromHuman?: boolean): void;
  start(
    project: string,
    cwd: string,
    task: string,
    options?: StartOptions,
  ): unknown;
};

// The running agent the chat box talks to for `target`: the picked agent,
// or the picked project's lead (its latest running agent; on a tie, the one
// started last). undefined: none runs.
export function targetAgent(
  agents: Pick<AgentsLike, 'list' | 'isRunning'>,
  target: ChatTarget,
): AgentView | undefined {
  if ('agent' in target)
    return agents.isRunning(target.agent)
      ? agents.list().find((a) => a.id === target.agent)
      : undefined;
  return agents
    .list()
    .filter(
      (a) =>
        a.project === target.project &&
        a.status !== 'stopped' &&
        a.status !== 'error',
    )
    .reduce<AgentView | undefined>(
      (latest, a) => (!latest || a.startedAt >= latest.startedAt ? a : latest),
      undefined,
    );
}

// The user's own words to the picked agent, or to the picked project: its
// lead, started with the words as its task if it isn't running (through the
// agent limit). Returns true, or the line to say instead.
export function sendToTarget(
  agents: AgentsLike,
  projects: ProjectInfo[],
  target: ChatTarget | undefined,
  text: string,
): true | string {
  if (!target) return LINES.notRunning('the agent');
  if ('agent' in target) {
    if (!agents.isRunning(target.agent)) return LINES.notRunning(target.agent);
    agents.send(target.agent, text, true);
    return true;
  }
  const name = target.project;
  const running = targetAgent(agents, target);
  if (running) {
    agents.send(running.id, text, true);
    return true;
  }
  const project = projects.find((p) => p.name === name && !p.missing);
  if (!project) return `${name} is no longer a project.`;
  try {
    // Its lead, started again (a project or chat has one lead).
    agents.start(project.name, projectFolder(project), text, {
      fromHuman: true,
    });
    return true;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

// A slash command the user typed for the picked agent or project: only to
// one that runs already (a command is no task to start a lead with), and
// the same one the chat box's menu listed commands for. Returns true, or
// the line to show instead.
export function commandToTarget(
  agents: Pick<AgentsLike, 'list' | 'isRunning'> & {
    runCommand(id: string, name: string, args: string): void;
  },
  target: ChatTarget | undefined,
  name: string,
  args: string,
): true | string {
  if (!target) return LINES.notRunning('the agent');
  const agent = targetAgent(agents, target);
  if (!agent)
    return 'agent' in target
      ? LINES.notRunning(target.agent)
      : `Nothing runs in ${target.project} yet. Send it a message first, then its commands work here.`;
  try {
    agents.runCommand(agent.id, name, args);
    return true;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

// The user's global CLAUDE.md, for the orchestrator at Home (agents read it
// themselves through the app's Claude folder).
export function userClaudeMd(home = os.homedir()): string | undefined {
  try {
    return readFileSync(path.join(home, '.claude', 'CLAUDE.md'), 'utf8');
  } catch {
    return undefined;
  }
}

function isFolder(dir: string): boolean {
  try {
    return statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

function realOrSelf(dir: string): string {
  try {
    return realpathSync(dir);
  } catch {
    return path.resolve(dir);
  }
}
