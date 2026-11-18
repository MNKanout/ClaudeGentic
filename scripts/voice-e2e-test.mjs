// End-to-end voice test with the real orchestrator (uses the Claude Max login
// through the Agent SDK). The fake microphone says, with pauses:
//   1. a task: start an agent in vo-sandbox to list its files,
//   2. a status question about that agent,
//   3. "Wait, stop." over the spoken status summary.
// Expected: the task is transcribed and acknowledged out loud, a vo-sandbox
// agent card appears, the summary is spoken, and talking over it stops the
// speech and cancels the reply. In test mode the orchestrator can only see
// ~/dev/vo-sandbox.
//
// Usage: node scripts/voice-e2e-test.mjs
//   VO_E2E_BARGE_AFTER=<secs>  pause after the question before talking over
//                               the reply (default 9; 0 = don't talk over it)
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

const BARGE_AFTER = Number(process.env.VO_E2E_BARGE_AFTER ?? 9);
const TASK = 'Start an agent in the vo sandbox project to list its files.';
const QUESTION =
  'What is the status of the vo sandbox agent? Tell me what it found.';
const BARGE = 'Wait, stop.';

const work = workDir('voice-e2e');
const parts = [4, TASK, 45, QUESTION];
if (BARGE_AFTER > 0) parts.push(BARGE_AFTER, BARGE);
parts.push(25);
const wav = makeWav(work, parts);
const stopApp = startApp(work, wav.file);

const checks = {};
let report = {};
try {
  await waitFor(
    'the voice connection',
    () => evaluate('window.voiceTrace?.samples.length > 0'),
    240_000,
  );
  // The microphone file starts with the connection; wait until it is done.
  await sleep((wav.secs + 5) * 1000);
  const state = await evaluate('window.api.getState()');
  const trace = await evaluate('window.voiceTrace');
  const origin = await evaluate('performance.timeOrigin');
  writeFileSync(
    path.join(work, 'run.json'),
    JSON.stringify({ state, trace, origin }),
  );

  // Put everything on the wall clock.
  const events = trace.events.map(([t, name]) => [origin + t, name]);
  const spokenAfter = (time) =>
    events.some(([t, name]) => name === 'bot-started' && t > time);
  const said = state.transcript.filter(
    (e) => e.speaker === 'you' && e.via === 'voice',
  );
  const task = said.find((e) => /sand ?box|agent/i.test(e.text));
  const question = said.find((e) => /status|found/i.test(e.text));

  checks.taskTranscribed = Boolean(task);
  checks.acknowledgedOutLoud = Boolean(task) && spokenAfter(task.time);
  const agent = state.agents.find((a) => a.project === 'vo-sandbox');
  checks.agentCardInVoSandbox = Boolean(agent);
  checks.onlyVoSandboxAgents = state.agents.every(
    (a) => a.project === 'vo-sandbox',
  );
  checks.questionTranscribed = Boolean(question);
  checks.summarySpoken = Boolean(question) && spokenAfter(question.time);
  if (BARGE_AFTER > 0) {
    checks.replyInterrupted = state.transcript.some(
      (e) =>
        e.speaker === 'system' &&
        e.text === 'Reply interrupted.' &&
        question &&
        e.time > question.time,
    );
    // Measure the barge-in from the question on: its runs are then the
    // question and the barge-in, as the analysis expects.
    const from = question ? question.time - origin - 15_000 : 0;
    const bargeIn = analyse(
      {
        samples: trace.samples.filter(([t]) => t >= from),
        events: trace.events.filter(([t]) => t >= from),
      },
      300,
    );
    checks.speechStoppedWhenTalkedOver = bargeIn.verdict === 'pass';
    report.bargeIn = {
      verdict: bargeIn.verdict,
      why: bargeIn.why,
      latencyMs: bargeIn.latencyMs,
      incomingAudioSilentAfterMs: bargeIn.incomingAudioSilentAfterMs,
    };
  }
  const start = state.transcript[0]?.time ?? 0;
  report.transcript = state.transcript.map((e) => [
    Math.round((e.time - start) / 100) / 10,
    e.speaker + (e.via ? ' (spoken)' : ''),
    e.text,
  ]);
  report.agents = state.agents.map((a) => ({
    project: a.project,
    status: a.status,
    lastResult: a.lastResult,
  }));
  report.speechEvents = events
    .filter(([, name]) => name.startsWith('bot') || name === 'user-started')
    .map(([t, name]) => [Math.round((t - start) / 100) / 10, name]);
} catch (err) {
  report.error = String(err);
} finally {
  stopApp();
}
await sleep(4000);
const passed =
  !report.error &&
  Object.keys(checks).length > 0 &&
  Object.values(checks).every(Boolean);
console.log(
  JSON.stringify(
    { verdict: passed ? 'pass' : 'fail', checks, ...report, work },
    null,
    2,
  ),
);
process.exit(passed ? 0 : 1);
