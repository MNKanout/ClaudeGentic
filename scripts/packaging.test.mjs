import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
  existsSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  BUNDLE_ID,
  copyRuntimePackages,
  dmgName,
  hdiutilArgs,
  signArgs,
  dependencyClosure,
  isVoiceFile,
  stageResources,
} from './packaging.mjs';

const dirs = [];
afterEach(() => {
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

// A project whose node_modules hold the packages given (name -> package.json).
function project(packages) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'vo-pack-'));
  dirs.push(root);
  for (const [dir, json] of Object.entries(packages)) {
    const full = path.join(root, 'node_modules', dir);
    mkdirSync(full, { recursive: true });
    writeFileSync(path.join(full, 'package.json'), JSON.stringify(json));
    writeFileSync(path.join(full, 'index.js'), '');
  }
  return root;
}

const names = (root, closure) =>
  closure
    .map((dir) => path.relative(path.join(root, 'node_modules'), dir))
    .sort();

describe('dependencyClosure', () => {
  it('follows dependencies and required peers, never the platform packages', () => {
    const root = project({
      sdk: {
        dependencies: { a: '1' },
        peerDependencies: { peer: '1', 'opt-peer': '1' },
        peerDependenciesMeta: { 'opt-peer': { optional: true } },
        optionalDependencies: {
          '@anthropic-ai/claude-agent-sdk-darwin-arm64': '1',
          'missing-optional': '1',
        },
      },
      a: { dependencies: { b: '1' } },
      b: {},
      peer: {},
      '@anthropic-ai/claude-agent-sdk-darwin-arm64': {},
      unrelated: {},
    });
    expect(names(root, dependencyClosure(['sdk'], root))).toEqual([
      'a',
      'b',
      'peer',
      'sdk',
    ]);
  });

  it('finds a nested copy before the top-level one', () => {
    const root = project({
      a: { dependencies: { b: '2' } },
      'a/node_modules/b': {},
      b: {},
    });
    expect(names(root, dependencyClosure(['a'], root))).toEqual([
      'a',
      'a/node_modules/b',
    ]);
  });

  it('fails for a required package that is not installed', () => {
    const root = project({ a: { dependencies: { gone: '1' } } });
    expect(() => dependencyClosure(['a'], root)).toThrow(/gone/);
  });
});

describe('copyRuntimePackages', () => {
  it('copies the closure into <build>/node_modules, without the Claude Code binary', () => {
    const root = project({
      '@anthropic-ai/claude-agent-sdk': {
        optionalDependencies: {
          '@anthropic-ai/claude-agent-sdk-darwin-arm64': '1',
        },
      },
      '@anthropic-ai/claude-agent-sdk-darwin-arm64': {},
      zod: {},
      'zod/.claude': {},
      '@modelcontextprotocol/sdk': { dependencies: { dep: '1' } },
      dep: {},
      react: {},
    });
    const build = mkdtempSync(path.join(os.tmpdir(), 'vo-build-'));
    dirs.push(build);
    copyRuntimePackages(build, root);
    const has = (name) =>
      existsSync(path.join(build, 'node_modules', name, 'package.json'));
    expect(has('zod')).toBe(true);
    expect(has('dep')).toBe(true);
    expect(has('@anthropic-ai/claude-agent-sdk')).toBe(true);
    expect(has('@anthropic-ai/claude-agent-sdk-darwin-arm64')).toBe(false);
    expect(has('react')).toBe(false);
    expect(existsSync(path.join(build, 'node_modules/zod/.claude'))).toBe(
      false,
    );
  });
});

describe('isVoiceFile', () => {
  it('keeps only the Python files, pyproject.toml and uv.lock at the top', () => {
    for (const out of [
      '.venv/bin/python',
      '__pycache__/bot.pyc',
      'tests/test_bot.py',
      '.pytest_cache/x',
      '.DS_Store',
      '.claude/settings.json',
      '.env',
      'notes.md',
      'sub/helper.py',
    ])
      expect(isVoiceFile(out)).toBe(false);
    for (const kept of ['bot.py', 'pyproject.toml', 'uv.lock', ''])
      expect(isVoiceFile(kept)).toBe(true);
  });
});

describe('stageResources', () => {
  it('stages the voice files and uv with its licenses', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'vo-stage-'));
    dirs.push(root);
    const voice = path.join(root, 'voice');
    for (const file of [
      'bot.py',
      'uv.lock',
      'pyproject.toml',
      'notes.md',
      '.venv/x',
      'tests/test_bot.py',
      '__pycache__/bot.pyc',
      '.DS_Store',
    ]) {
      mkdirSync(path.dirname(path.join(voice, file)), { recursive: true });
      writeFileSync(path.join(voice, file), '');
    }
    const uvDir = path.join(root, 'uv-cache');
    mkdirSync(uvDir);
    for (const file of ['uv', 'LICENSE-MIT', 'LICENSE-APACHE'])
      writeFileSync(path.join(uvDir, file), file);
    const stage = path.join(root, 'stage');
    await stageResources(root, stage, async () => uvDir);
    expect(readdirSync(path.join(stage, 'voice')).sort()).toEqual([
      'bot.py',
      'pyproject.toml',
      'uv.lock',
    ]);
    expect(readdirSync(path.join(stage, 'bin')).sort()).toEqual([
      'uv',
      'uv-LICENSE-APACHE',
      'uv-LICENSE-MIT',
    ]);
  });
});

describe('dmg and signing arguments', () => {
  it('names the dmg after version and arch', () => {
    expect(dmgName('0.1.0', 'arm64')).toBe('ClaudeGentic-0.1.0-arm64.dmg');
  });
  it('makes a compressed ClaudeGentic volume from the staged folder', () => {
    const args = hdiutilArgs('/s', '/o.dmg');
    expect(args.slice(0, 4)).toEqual([
      'create',
      '-volname',
      'ClaudeGentic',
      '-srcfolder',
    ]);
    expect(args).toContain('ULFO');
    expect(args.at(-1)).toBe('/o.dmg');
  });
  it('signs ad hoc, deep and with our identifier only when asked', () => {
    expect(signArgs({ path: '/a/uv' })).toEqual([
      '--force',
      '--sign',
      '-',
      '/a/uv',
    ]);
    expect(
      signArgs({ path: '/a.app', identifier: BUNDLE_ID, deep: true }),
    ).toEqual([
      '--force',
      '--sign',
      '-',
      '--identifier',
      BUNDLE_ID,
      '--deep',
      '/a.app',
    ]);
  });
});
