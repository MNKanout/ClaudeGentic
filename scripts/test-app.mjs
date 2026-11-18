// Shared helpers for the automated app tests: build a fake-microphone WAV
// with macOS `say`, start the app with it, and drive the window over the
// Chrome DevTools Protocol.
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const CDP_PORT = 9333;
const RATE = 16000;
const root = path.dirname(path.dirname(new URL(import.meta.url).pathname));

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function workDir(name) {
  return mkdtempSync(path.join(os.tmpdir(), `vo-${name}-`));
}

// The PCM samples of a 16-bit WAV file (skips the header chunks).
function pcmOf(wav) {
  let offset = 12;
  while (offset < wav.length) {
    const id = wav.toString('ascii', offset, offset + 4);
    const size = wav.readUInt32LE(offset + 4);
    if (id === 'data') return wav.subarray(offset + 8, offset + 8 + size);
    offset += 8 + size + (size % 2);
  }
  throw new Error('No data chunk in WAV');
}

function wavFile(pcm) {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVEfmt ', 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(1, 22); // mono
  header.writeUInt32LE(RATE, 24);
  header.writeUInt32LE(RATE * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

// Writes a WAV of spoken text and silences, e.g. [2, 'Hello', 5], where a
// number is seconds of silence. Returns its path and when each phrase starts.
export function makeWav(work, parts) {
  const chunks = [];
  const starts = [];
  let samples = 0;
  for (const part of parts) {
    let pcm;
    if (typeof part === 'number') {
      pcm = Buffer.alloc(Math.round(part * RATE) * 2);
    } else {
      const file = path.join(work, `say-${chunks.length}.wav`);
      execFileSync('say', [
        '-o',
        file,
        '--file-format=WAVE',
        `--data-format=LEI16@${RATE}`,
        part,
      ]);
      pcm = pcmOf(readFileSync(file));
      starts.push({ text: part, atSecs: samples / RATE });
    }
    chunks.push(pcm);
    samples += pcm.length / 2;
  }
  const file = path.join(work, 'mic.wav');
  writeFileSync(file, wavFile(Buffer.concat(chunks)));
  return { file, starts, secs: samples / RATE };
}

// Starts the app with the WAV as its microphone (played once) in its own
// process group. Returns a stop() function.
export function startApp(work, wav, env = {}) {
  const log = openSync(path.join(work, 'app.log'), 'w');
  const app = spawn(
    'npx',
    ['electron-forge', 'start', '--', `--remote-debugging-port=${CDP_PORT}`],
    {
      cwd: root,
      detached: true,
      stdio: ['ignore', log, log],
      env: {
        ...process.env,
        VO_TEST_FAKE_AUDIO: `${wav}%noloop`,
        VO_TEST_MUTE_OUTPUT: '1',
        ...env,
      },
    },
  );
  return () => {
    try {
      process.kill(-app.pid, 'SIGTERM');
    } catch {
      // already gone
    }
  };
}

// Evaluates a JS expression in the app window and returns its value.
export async function evaluate(expression) {
  const targets = await (
    await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)
  ).json();
  const page = targets.find(
    (t) => t.type === 'page' && t.url.startsWith('http://localhost'),
  );
  if (!page) throw new Error('No app page yet');
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve);
    ws.addEventListener('error', reject);
  });
  ws.send(
    JSON.stringify({
      id: 1,
      method: 'Runtime.evaluate',
      params: { expression, awaitPromise: true, returnByValue: true },
    }),
  );
  const reply = await new Promise((resolve) =>
    ws.addEventListener('message', (e) => {
      const msg = JSON.parse(e.data);
      if (msg.id === 1) resolve(msg);
    }),
  );
  ws.close();
  return reply.result?.result?.value;
}

export async function waitFor(what, check, timeoutMs) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    try {
      const value = await check();
      if (value) return value;
    } catch {
      // the app is still starting
    }
    await sleep(500);
  }
  throw new Error(`Timed out waiting for ${what}`);
}
