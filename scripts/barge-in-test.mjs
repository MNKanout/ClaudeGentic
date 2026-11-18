// Automated barge-in test. Starts the app with a fake microphone that plays a
// WAV file: a long sentence, a pause while the app repeats it, then more
// speech over the app's reply. Measures, in the window and on one clock, how
// long the app's speech keeps playing after the user starts talking over it.
//
// Usage: node scripts/barge-in-test.mjs   (needs the speech models downloaded)
// Prints a JSON result and exits 0 when speech stopped within the limit.
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { analyse } from './barge-in-analysis.mjs';

// From the user's first sound until the app's speech is no longer heard.
const LIMIT_MS = Number(process.env.VO_BARGE_IN_LIMIT_MS ?? 300);
const CDP_PORT = 9333;
const RATE = 16000;
const root = path.dirname(path.dirname(new URL(import.meta.url).pathname));
const work = mkdtempSync(path.join(os.tmpdir(), 'vo-barge-in-'));

// --- Test audio --------------------------------------------------------------

function sayPcm(text) {
  const file = path.join(
    work,
    `say-${Math.random().toString(36).slice(2)}.wav`,
  );
  execFileSync('say', [
    '-o',
    file,
    '--file-format=WAVE',
    `--data-format=LEI16@${RATE}`,
    text,
  ]);
  return pcmOf(readFileSync(file));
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

const silence = (secs) => Buffer.alloc(Math.round(secs * RATE) * 2);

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

const first = sayPcm(
  'This is a test of the voice orchestrator. Please repeat this whole sentence back to me slowly and clearly, so I can interrupt you in the middle.',
);
const second = sayPcm('Wait, wait. Please stop for a moment.');
const audioFile = path.join(work, 'barge-in.wav');
writeFileSync(
  audioFile,
  wavFile(Buffer.concat([silence(4), first, silence(5), second, silence(15)])),
);

// --- Run the app -------------------------------------------------------------

const log = openSync(path.join(work, 'app.log'), 'w');
const app = spawn(
  'npx',
  ['electron-forge', 'start', '--', `--remote-debugging-port=${CDP_PORT}`],
  {
    cwd: root,
    detached: true, // its own process group, so the whole tree can be stopped
    stdio: ['ignore', log, log],
    env: {
      ...process.env,
      VO_TEST_FAKE_AUDIO: `${audioFile}%noloop`,
      VO_TEST_MUTE_OUTPUT: '1',
    },
  },
);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function evaluate(expression) {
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

async function waitFor(what, check, timeoutMs) {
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

function stopApp() {
  try {
    process.kill(-app.pid, 'SIGTERM');
  } catch {
    // already gone
  }
}

// --- Main --------------------------------------------------------------------

let result;
try {
  await waitFor(
    'the voice connection',
    () => evaluate('window.voiceTrace?.samples.length > 0'),
    240_000,
  );
  // Wait for the reply to the second utterance (or give up after 60 s).
  await waitFor(
    'the app to finish replying',
    async () =>
      (await evaluate(
        'window.voiceTrace.events.filter(([, e]) => e === "bot-started").length',
      )) >= 2 &&
      (await evaluate('window.voiceTrace.events.at(-1)[1]')) === 'bot-stopped',
    60_000,
  ).catch(() => {});
  const trace = await evaluate('window.voiceTrace');
  trace.stats = await evaluate(`(async () => {
    const out = [];
    (await window.voiceTransport.pc.getStats()).forEach((r) => {
      if (r.type === 'inbound-rtp' && r.kind === 'audio') out.push(r);
    });
    return out;
  })()`);
  writeFileSync(path.join(work, 'trace.json'), JSON.stringify(trace));
  result = analyse(trace, LIMIT_MS);
} catch (err) {
  result = { verdict: 'error', why: String(err) };
} finally {
  stopApp();
}
await sleep(4000);
result.work = work;
console.log(JSON.stringify(result, null, 2));
process.exit(result.verdict === 'pass' ? 0 : 1);
