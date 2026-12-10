// Downloads the pinned uv release for Apple Silicon into build-cache/uv, so
// the packaged app can bundle it and users never have to install uv. Every
// download is checked against a SHA-256 written down here, so a changed or
// tampered file is refused. To update uv: change UV_VERSION and the hashes
// (the release's .sha256 file; the licenses are hashed from the same tag, and
// the uv inside the archive is hashed after extracting it).
import { createHash } from 'node:crypto';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';

export const UV_VERSION = '0.13.13';
const RELEASE = `https://github.com/astral-sh/uv/releases/download/${UV_VERSION}`;
const SOURCE = `https://raw.githubusercontent.com/astral-sh/uv/${UV_VERSION}`;
const ARCHIVE = {
  name: 'uv-aarch64-apple-darwin.tar.gz',
  url: `${RELEASE}/uv-aarch64-apple-darwin.tar.gz`,
  sha256: '9e859ab62a9ad9a37ad8f33bb6982fd1529f1d6cd166355b77eb30fec703a5e5',
};
// The uv program inside the archive.
const UV_BINARY_SHA256 =
  'e3884223f0cef50c8691167411c9607bc9f4dbf62f936a783abc8a5a250cde80';
const DOWNLOAD_TIMEOUT_MS = 120_000;
// uv is MIT or Apache-2.0: both texts ship with it.
const LICENSES = [
  {
    name: 'LICENSE-MIT',
    url: `${SOURCE}/LICENSE-MIT`,
    sha256: '1cc45f0d9906624c92d834f7890c75f1f6fc6e5216743a8a26cb089dd0ca72b3',
  },
  {
    name: 'LICENSE-APACHE',
    url: `${SOURCE}/LICENSE-APACHE`,
    sha256: 'c71d239df91726fc519c6eb72d318ec65820627232b2f796219e87dcf35d0ab4',
  },
];

async function download({ url, sha256 }) {
  const response = await fetch(url, {
    signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`${url} answered ${response.status}`);
  const data = Buffer.from(await response.arrayBuffer());
  const actual = createHash('sha256').update(data).digest('hex');
  if (actual !== sha256)
    throw new Error(`${url} has SHA-256 ${actual}, expected ${sha256}`);
  return data;
}

function hasHash(file, sha256) {
  try {
    return (
      createHash('sha256').update(readFileSync(file)).digest('hex') === sha256
    );
  } catch {
    return false;
  }
}

// Returns the folder holding `uv` and its licenses, downloading them first
// unless an earlier build left them there.
export async function fetchUv(cacheRoot = 'build-cache/uv') {
  const dir = path.resolve(cacheRoot, UV_VERSION);
  const wanted = [{ name: 'uv', sha256: UV_BINARY_SHA256 }, ...LICENSES];
  // Checked again on every build: the cache is only trusted if it still
  // holds exactly the pinned files.
  if (wanted.every((file) => hasHash(path.join(dir, file.name), file.sha256)))
    return dir;

  // Built beside the final folder and renamed at the end, so an interrupted
  // download never leaves a half-filled cache that looks complete.
  mkdirSync(path.dirname(dir), { recursive: true });
  const work = mkdtempSync(path.join(os.tmpdir(), 'uv-fetch-'));
  const staged = path.join(path.dirname(dir), `.${UV_VERSION}.partial`);
  try {
    rmSync(staged, { recursive: true, force: true });
    mkdirSync(staged);
    const archive = path.join(work, ARCHIVE.name);
    writeFileSync(archive, await download(ARCHIVE));
    execFileSync('/usr/bin/tar', [
      '-xzf',
      archive,
      '-C',
      staged,
      '--strip-components=1',
      'uv-aarch64-apple-darwin/uv',
    ]);
    if (!hasHash(path.join(staged, 'uv'), UV_BINARY_SHA256))
      throw new Error('The uv in the archive is not the pinned one.');
    chmodSync(path.join(staged, 'uv'), 0o755);
    for (const license of LICENSES)
      writeFileSync(path.join(staged, license.name), await download(license));
    rmSync(dir, { recursive: true, force: true });
    renameSync(staged, dir);
  } finally {
    rmSync(work, { recursive: true, force: true });
    rmSync(staged, { recursive: true, force: true });
  }
  return dir;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  console.log(await fetchUv());
}
