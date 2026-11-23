import fs, {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import git from 'isomorphic-git';
import { afterEach, describe, expect, it } from 'vitest';
import {
  MAX_FILE_BYTES,
  changedFiles,
  insideProject,
  listFiles,
  readProjectFile,
} from './projectFiles';

const made: string[] = [];
function tempDir(): string {
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'vo-code-')));
  made.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of made.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

// A git project with one commit, then: a.ts changed, b.ts deleted, c.ts new.
async function repo(): Promise<string> {
  const dir = tempDir();
  mkdirSync(path.join(dir, 'src'));
  writeFileSync(path.join(dir, 'src/a.ts'), 'const a = 1;\n');
  writeFileSync(path.join(dir, 'b.ts'), 'old\n');
  writeFileSync(path.join(dir, '.gitignore'), 'node_modules\n');
  await git.init({ fs, dir });
  for (const file of ['src/a.ts', 'b.ts', '.gitignore'])
    await git.add({ fs, dir, filepath: file });
  await git.commit({
    fs,
    dir,
    message: 'first',
    author: { name: 'Test', email: 'test@example.com' },
  });
  writeFileSync(path.join(dir, 'src/a.ts'), 'const a = 2;\n');
  unlinkSync(path.join(dir, 'b.ts'));
  writeFileSync(path.join(dir, 'c.ts'), 'new\n');
  mkdirSync(path.join(dir, 'node_modules/x'), { recursive: true });
  writeFileSync(path.join(dir, 'node_modules/x/i.js'), 'ignored\n');
  return dir;
}

describe('project files (read-only)', () => {
  it('lists a folder, folders first, without .git, marking heavy folders', async () => {
    const dir = await repo();
    const entries = await listFiles(dir);
    expect(entries.map((e) => e.name)).toEqual([
      'node_modules',
      'src',
      '.gitignore',
      'c.ts',
    ]);
    expect(entries[0]).toMatchObject({ dir: true, heavy: true });
    expect(await listFiles(dir, 'src')).toEqual([
      { name: 'a.ts', path: 'src/a.ts', dir: false },
    ]);
  });

  it('reports what changed since the last commit, ignoring ignored files', async () => {
    const dir = await repo();
    const { git: isGit, files } = await changedFiles(dir);
    expect(isGit).toBe(true);
    expect(files.sort((a, b) => a.path.localeCompare(b.path))).toEqual([
      { path: 'b.ts', status: 'D' },
      { path: 'c.ts', status: 'A' },
      { path: 'src/a.ts', status: 'M' },
    ]);
  });

  it('counts every file as new in a repository with no commit yet', async () => {
    const dir = tempDir();
    await git.init({ fs, dir });
    mkdirSync(path.join(dir, 'src'));
    writeFileSync(path.join(dir, 'src/a.ts'), 'a\n');
    writeFileSync(path.join(dir, '.gitignore'), 'secret.env\n');
    writeFileSync(path.join(dir, 'secret.env'), 'KEY=1\n');
    const { files } = await changedFiles(dir);
    expect(files.sort((a, b) => a.path.localeCompare(b.path))).toEqual([
      { path: '.gitignore', status: 'A' },
      { path: 'src/a.ts', status: 'A' },
    ]);
  });

  it('shows only its own changes when the project is a folder inside a repository', async () => {
    const dir = await repo();
    mkdirSync(path.join(dir, 'src/inner'));
    writeFileSync(path.join(dir, 'src/inner/x.ts'), 'x\n');
    expect((await changedFiles(path.join(dir, 'src'))).files).toEqual([
      { path: 'a.ts', status: 'M' },
      { path: 'inner/x.ts', status: 'A' },
    ]);
  });

  it('reads a file now and as it was, including a deleted one', async () => {
    const dir = await repo();
    expect(await readProjectFile(dir, 'src/a.ts')).toEqual({
      path: 'src/a.ts',
      text: 'const a = 2;\n',
      before: 'const a = 1;\n',
      inRepo: true,
    });
    expect(await readProjectFile(dir, 'b.ts')).toEqual({
      path: 'b.ts',
      text: '',
      before: 'old\n',
      deleted: true,
    });
    expect(await readProjectFile(dir, 'c.ts')).toEqual({
      path: 'c.ts',
      text: 'new\n',
      inRepo: true,
    });
  });

  it('shows files but no changes in a folder that is not a git project', async () => {
    const dir = tempDir();
    writeFileSync(path.join(dir, 'notes.txt'), 'hi\n');
    expect(await changedFiles(dir)).toEqual({ git: false, files: [] });
    expect(await readProjectFile(dir, 'notes.txt')).toEqual({
      path: 'notes.txt',
      text: 'hi\n',
    });
  });

  it('never reads outside the project: no "..", no absolute paths, no links out', async () => {
    const dir = await repo();
    const outside = tempDir();
    writeFileSync(path.join(outside, 'secret.txt'), 'secret\n');
    symlinkSync(path.join(outside, 'secret.txt'), path.join(dir, 'link.txt'));
    symlinkSync(outside, path.join(dir, 'linkdir'));
    for (const bad of [
      '../secret.txt',
      'src/../../secret.txt',
      path.join(outside, 'secret.txt'),
      'link.txt',
      'linkdir/secret.txt',
      'a\0b',
    ])
      await expect(readProjectFile(dir, bad)).rejects.toThrow();
    await expect(listFiles(dir, 'linkdir')).rejects.toThrow(
      'leads outside the project',
    );
    await expect(insideProject(dir, '..')).rejects.toThrow();
  });

  it("doesn't show large or binary files", async () => {
    const dir = tempDir();
    writeFileSync(path.join(dir, 'big.txt'), 'x'.repeat(MAX_FILE_BYTES + 1));
    writeFileSync(path.join(dir, 'img.bin'), Buffer.from([0, 1, 2, 0, 3]));
    expect(await readProjectFile(dir, 'big.txt')).toMatchObject({
      tooLarge: true,
      text: '',
    });
    expect(await readProjectFile(dir, 'img.bin')).toMatchObject({
      binary: true,
      text: '',
    });
  });
});
