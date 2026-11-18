// Automated barge-in test. Starts the app with a fake microphone that plays a
// WAV file: a long sentence, a pause while the app repeats it (in test echo
// mode, through the whole voice path but without Claude), then more speech
// over the app's reply. Measures, in the window and on one clock, how
// long the app's speech keeps playing after the user starts talking over it.
//
// Usage: node scripts/barge-in-test.mjs   (needs the speech models downloaded)
// Prints a JSON result and exits 0 when speech stopped within the limit.
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { analyse } from './barge-in-analysis.mjs';
import {
  evaluate,
  makeWav,
  sleep,
  startApp,
  waitFor,
  workDir,
} from './test-app.mjs';

// From the user's first sound until the app's speech is no longer heard.
const LIMIT_MS = Number(process.env.VO_BARGE_IN_LIMIT_MS ?? 300);
const work = workDir('barge-in');

// The app repeats the first sentence (test echo mode: no Claude involved),
// and the second is said over that reply.
const wav = makeWav(work, [
  4,
  'This is a test of the voice orchestrator. Please repeat this whole sentence back to me slowly and clearly, so I can interrupt you in the middle.',
  5,
  'Wait, wait. Please stop for a moment.',
  15,
]);
const stopApp = startApp(work, wav.file, { VO_TEST_ECHO: '1' });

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
