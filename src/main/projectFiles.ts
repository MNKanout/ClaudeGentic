// Read-only access to a project's files and its git changes, for the code
// view. Nothing here writes, and git is read with isomorphic-git (plain
// JavaScript) rather than the git program: an agent can write its project's
// .git/config, and settings there (fsmonitor, filters) make the git program
// run commands, which would run outside the agents' sandbox.
import fs from 'node:fs';
import { readdir, readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import git from 'isomorphic-git';
import type { ChangedFile, FileEntry, FileView } from '../shared/types';

// Larger files are not shown (the view says so).
export const MAX_FILE_BYTES = 1_000_000;
// Listed, but never opened on their own: heavy and rarely what you want.
const FOLDED = new Set([
  'node_modules',
  '.venv',
  'venv',
  'dist',
  'build',
  '.next',
  'target',
]);

// The real path of `rel` inside the project, or an error: no absolute paths,
// no "..", and nothing that leads outside through a link.
export async function insideProject(
  root: string,
  rel: string,
): Promise<string> {
  if (typeof rel !== 'string' || rel.includes('\0') || path.isAbsolute(rel))
    throw new Error('Not a path in the project.');
  const parts = rel.split(/[\\/]+/).filter(Boolean);
  if (parts.includes('..')) throw new Error('Not a path in the project.');
  const realRoot = await realpath(root);
  const full = path.join(realRoot, ...parts);
  let real: string;
  try {
    real = await realpath(full);
  } catch {
    // Gone (a deleted file): its path is still checked by name.
    real = full;
  }
  if (real !== realRoot && !real.startsWith(realRoot + path.sep))
    throw new Error('That path leads outside the project.');
  return real;
}

// One folder's entries, folders first. .git is never listed.
export async function listFiles(root: string, dir = ''): Promise<FileEntry[]> {
  const folder = await insideProject(root, dir);
  const entries = await readdir(folder, { withFileTypes: true });
  return entries
    .filter(
      (e) =>
        e.name !== '.git' &&
        (e.isDirectory() || e.isFile() || e.isSymbolicLink()),
    )
    .map((e) => ({
      name: e.name,
      path: dir ? `${dir}/${e.name}` : e.name,
      dir: e.isDirectory(),
      ...(FOLDED.has(e.name) ? { heavy: true } : {}),
    }))
    .sort(
      (a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name),
    );
}

async function gitRoot(root: string): Promise<string | undefined> {
  try {
    return await git.findRoot({ fs, filepath: await realpath(root) });
  } catch {
    return undefined;
  }
}

async function hasCommit(repo: string): Promise<boolean> {
  try {
    await git.resolveRef({ fs, dir: repo, ref: 'HEAD' });
    return true;
  } catch {
    return false;
  }
}

// Whether a repository path is the project folder, inside it, or a folder
// on the way to it (worth walking into).
function towardProject(file: string, prefix: string): boolean {
  return (
    !prefix ||
    file === prefix ||
    file.startsWith(`${prefix}/`) ||
    prefix.startsWith(`${file}/`)
  );
}

// A repository with no commit yet: every file git doesn't ignore is new.
async function filesOfNewRepo(repo: string, prefix: string) {
  const found: [string, ChangedFile['status']][] = [];
  await git.walk({
    fs,
    dir: repo,
    trees: [git.WORKDIR()],
    map: async (file, [entry]) => {
      if (file === '.') return true;
      if (!towardProject(file, prefix)) return null;
      if (await git.isIgnored({ fs, dir: repo, filepath: file })) return null;
      if ((await entry?.type()) === 'blob') found.push([file, 'A']);
      return true;
    },
  });
  return found;
}

// What changed since the last commit: modified, added (new, untracked
// included) and deleted files, relative to the project.
export async function changedFiles(
  root: string,
): Promise<{ git: boolean; files: ChangedFile[] }> {
  const realRoot = await realpath(root);
  const repo = await gitRoot(realRoot);
  if (!repo) return { git: false, files: [] };
  const prefix = path.relative(repo, realRoot).split(path.sep).join('/');
  let found: [string, ChangedFile['status']][];
  if (await hasCommit(repo)) {
    const matrix = await git.statusMatrix({
      fs,
      dir: repo,
      ...(prefix ? { filepaths: [prefix] } : {}),
    });
    found = [];
    for (const [file, head, workdir] of matrix) {
      if (head === 0 && workdir === 2) found.push([file, 'A']);
      else if (head === 1 && workdir === 0) found.push([file, 'D']);
      else if (head === 1 && workdir === 2) found.push([file, 'M']);
    }
  } else {
    found = await filesOfNewRepo(repo, prefix);
  }
  const files: ChangedFile[] = [];
  for (const [file, status] of found) {
    if (prefix && !file.startsWith(`${prefix}/`)) continue;
    files.push({ path: prefix ? file.slice(prefix.length + 1) : file, status });
  }
  return { git: true, files };
}

function looksBinary(buffer: Buffer): boolean {
  return buffer.subarray(0, 8000).includes(0);
}

async function headText(
  repo: string,
  file: string,
): Promise<string | undefined> {
  try {
    const oid = await git.resolveRef({ fs, dir: repo, ref: 'HEAD' });
    const { blob } = await git.readBlob({ fs, dir: repo, oid, filepath: file });
    const buffer = Buffer.from(blob);
    if (buffer.length > MAX_FILE_BYTES || looksBinary(buffer)) return undefined;
    return buffer.toString('utf8');
  } catch {
    return undefined; // not in the last commit: a new file
  }
}

// A file as it is now and, in a git project, as it was in the last commit.
export async function readProjectFile(
  root: string,
  rel: string,
): Promise<FileView> {
  const full = await insideProject(root, rel);
  const realRoot = await realpath(root);
  const repo = await gitRoot(realRoot);
  const inRepo = repo
    ? path.relative(repo, full).split(path.sep).join('/')
    : undefined;
  const before = repo && inRepo ? await headText(repo, inRepo) : undefined;
  let info;
  try {
    info = await stat(full);
  } catch {
    // Deleted since the last commit.
    return {
      path: rel,
      text: '',
      deleted: true,
      ...(before !== undefined ? { before } : {}),
    };
  }
  if (!info.isFile()) throw new Error('Not a file.');
  if (info.size > MAX_FILE_BYTES)
    return { path: rel, text: '', tooLarge: true };
  const buffer = await readFile(full);
  if (looksBinary(buffer)) return { path: rel, text: '', binary: true };
  return {
    path: rel,
    text: buffer.toString('utf8'),
    ...(before !== undefined ? { before } : {}),
    ...(repo ? { inRepo: true } : {}),
  };
}
