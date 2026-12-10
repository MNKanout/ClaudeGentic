// Build steps for the packaged app (used by forge.config.mts).
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
} from 'node:fs';
import { execFile } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { fetchUv } from './fetch-uv.mjs';

// What the main process loads from node_modules at runtime (they are marked
// external in vite.main.config.mts, so the bundle does not contain them).
export const RUNTIME_PACKAGES = [
  '@anthropic-ai/claude-agent-sdk',
  'zod',
  '@modelcontextprotocol/sdk',
];

// The SDK's own copy of Claude Code is proprietary, so it is never shipped:
// the app runs the user's installed `claude` instead (src/main/sdk.ts).
export const NOT_SHIPPED = /^@anthropic-ai\/claude-agent-sdk-/;

function readJson(file) {
  return JSON.parse(readFileSync(file, 'utf8'));
}

// The folder of package `name` as `fromDir` would load it: its own
// node_modules, then each parent's, as Node looks.
function findPackage(name, fromDir, projectRoot) {
  for (let dir = fromDir; ; dir = path.dirname(dir)) {
    const candidate = path.join(dir, 'node_modules', name);
    if (existsSync(path.join(candidate, 'package.json'))) return candidate;
    if (dir === projectRoot || dir === path.dirname(dir)) return undefined;
  }
}

// Every package the `roots` need to run: their dependencies, and the peer
// dependencies they ask the app to provide, and so on. Returns the folders.
export function dependencyClosure(roots, projectRoot) {
  const found = new Set();
  const visit = (name, fromDir, optional) => {
    if (NOT_SHIPPED.test(name)) return;
    const dir = findPackage(name, fromDir, projectRoot);
    if (!dir) {
      if (optional) return;
      throw new Error(`${name} is needed but is not installed. Run npm ci.`);
    }
    if (found.has(dir)) return;
    found.add(dir);
    const pkg = readJson(path.join(dir, 'package.json'));
    const peerMeta = pkg.peerDependenciesMeta ?? {};
    for (const dep of Object.keys(pkg.dependencies ?? {}))
      visit(dep, dir, false);
    for (const dep of Object.keys(pkg.peerDependencies ?? {}))
      visit(dep, dir, Boolean(peerMeta[dep]?.optional));
    for (const dep of Object.keys(pkg.optionalDependencies ?? {}))
      visit(dep, dir, true);
  };
  for (const name of roots) visit(name, projectRoot, false);
  return [...found];
}

// Copies the runtime packages into <buildPath>/node_modules, which then goes
// into app.asar. A package's own nested node_modules are copied as separate
// members of the closure, so only what is needed comes along.
export function copyRuntimePackages(buildPath, projectRoot) {
  const copied = path.join(buildPath, 'node_modules');
  const modulesRoot = path.join(projectRoot, 'node_modules');
  for (const dir of dependencyClosure(RUNTIME_PACKAGES, projectRoot)) {
    const target = path.join(copied, path.relative(modulesRoot, dir));
    cpSync(dir, target, {
      recursive: true,
      // No nested node_modules (copied as their own members) and no
      // dotfiles or folders (.claude, .github, .eslintrc): they are
      // tooling, and may hold local settings.
      filter: (source) =>
        !path
          .relative(dir, source)
          .split(path.sep)
          .some((part) => part === 'node_modules' || part.startsWith('.')),
    });
  }
  assertNoLocalFiles(copied);
}

// Fails the build if a local settings folder or env file got into the copy.
function assertNoLocalFiles(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === '.claude' || entry.name.startsWith('.env'))
      throw new Error(`${path.join(dir, entry.name)} must not be shipped.`);
    if (entry.isDirectory()) assertNoLocalFiles(path.join(dir, entry.name));
  }
}

// What the voice process needs from voice/: the Python files at its top
// and the project and lock files. Nothing else (no .venv, tests, caches,
// dotfiles or whatever else ends up in the folder).
export function isVoiceFile(relative) {
  return (
    relative === '' ||
    (!relative.includes(path.sep) &&
      (relative.endsWith('.py') ||
        relative === 'pyproject.toml' ||
        relative === 'uv.lock'))
  );
}

// Fills `stageDir` with what is shipped next to app.asar, in Resources:
// voice/ (the Python voice process) and bin/ (uv and its licenses).
export async function stageResources(projectRoot, stageDir, fetch = fetchUv) {
  rmSync(stageDir, { recursive: true, force: true });
  const voiceSource = path.join(projectRoot, 'voice');
  cpSync(voiceSource, path.join(stageDir, 'voice'), {
    recursive: true,
    filter: (source) => isVoiceFile(path.relative(voiceSource, source)),
  });
  const uvDir = await fetch(path.join(projectRoot, 'build-cache', 'uv'));
  const bin = path.join(stageDir, 'bin');
  mkdirSync(bin, { recursive: true });
  cpSync(path.join(uvDir, 'uv'), path.join(bin, 'uv'));
  cpSync(path.join(uvDir, 'LICENSE-MIT'), path.join(bin, 'uv-LICENSE-MIT'));
  cpSync(
    path.join(uvDir, 'LICENSE-APACHE'),
    path.join(bin, 'uv-LICENSE-APACHE'),
  );
}

const run = promisify(execFile);

export const BUNDLE_ID = 'io.github.mnkanout.claudegentic';

// Signs the whole .app ad hoc (no developer certificate) under our own
// bundle id. Electron's own ad-hoc signature goes invalid when the Info.plist
// is edited afterwards, and macOS then calls a downloaded copy "damaged"
// instead of offering Open Anyway. uv is signed first because --deep does
// not reach a loose binary in Resources.
export function signArgs(target) {
  return [
    '--force',
    '--sign',
    '-',
    ...(target.identifier ? ['--identifier', target.identifier] : []),
    ...(target.deep ? ['--deep'] : []),
    target.path,
  ];
}

export async function signAdHoc(appPath) {
  const codesign = '/usr/bin/codesign';
  const uv = path.join(appPath, 'Contents', 'Resources', 'bin', 'uv');
  await run(codesign, signArgs({ path: uv }));
  await run(
    codesign,
    signArgs({ path: appPath, identifier: BUNDLE_ID, deep: true }),
  );
  await run(codesign, ['--verify', '--deep', '--strict', appPath]);
}

// ClaudeGentic-<version>-<arch>.dmg
export function dmgName(version, arch) {
  return `ClaudeGentic-${version}-${arch}.dmg`;
}

// hdiutil arguments: the staged folder becomes a compressed (ULFO) volume.
export function hdiutilArgs(stageDir, outFile) {
  return [
    'create',
    '-volname',
    'ClaudeGentic',
    '-srcfolder',
    stageDir,
    '-fs',
    'HFS+',
    '-format',
    'ULFO',
    '-ov',
    outFile,
  ];
}

// Builds the drag-to-Applications DMG with macOS's own tools: the app and a
// link to /Applications in a temporary folder. ditto keeps the signature
// (symlinks, extended attributes) intact. Returns the DMG path.
export async function makeDmg(appPath, outDir, version, arch) {
  mkdirSync(outDir, { recursive: true });
  const stage = mkdtempSync(path.join(os.tmpdir(), 'claudegentic-dmg-'));
  const outFile = path.join(outDir, dmgName(version, arch));
  try {
    await run('/usr/bin/ditto', [
      appPath,
      path.join(stage, path.basename(appPath)),
    ]);
    symlinkSync('/Applications', path.join(stage, 'Applications'));
    await run('/usr/bin/hdiutil', hdiutilArgs(stage, outFile));
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
  return outFile;
}
