// End-to-end voice test with the real orchestrator (uses the Claude Max login
// through the Agent SDK). The fake microphone says, with pauses:
//   1. a task: start an agent in vo-sandbox to list its files,
//   2. a status question about that agent,
//   3. "Wait, stop." over the spoken status summary,
//   4. a request for a long story, and "Stop." about 2 s later, while the
//      reply is still being written or has only just started.
// Expected: the task is transcribed and acknowledged out loud, a vo-sandbox
// agent card appears, the agent's announcement (done, or its report) is
// spoken in the pause after the task (an approval request is shown and
// chimed instead, never spoken), the summary is spoken, and talking
// over a reply stops the speech and cancels the reply. In test mode the
// orchestrator can only see ~/dev/vo-sandbox.
//
// Usage: node scripts/voice-e2e-test.mjs
//   VO_E2E_BARGE_AFTER=<secs>  pause after the question before talking over
//                               the reply (default 9; 0 = don't talk over it)
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import os from 'node:os';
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
const STORY =
  'Tell me a long story about the sea, in at least ten sentences, please.';

// The app's voice process (Python, run by uv in voice/), if one is running.
function voiceProcesses() {
  try {
    return execFileSync('pgrep', ['-fl', '[v]oice-orchestrator/voice'], {
      encoding: 'utf8',
    }).trim();
  } catch {
    return '';
  }
}

const work = workDir('voice-e2e');
const parts = [4, TASK, 45, QUESTION];
if (BARGE_AFTER > 0) parts.push(BARGE_AFTER, BARGE, 12, STORY, 2, 'Stop.');
parts.push(25);
const wav = makeWav(work, parts);
// The one project the app knows: the sandbox folder.
const config = path.join(work, 'config.json');
writeFileSync(
  config,
  JSON.stringify({
    projects: [{ path: path.join(os.homedir(), 'dev', 'vo-sandbox') }],
  }),
);
const stopApp = startApp(work, wav.file, { VO_TEST_CONFIG: config });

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
  const story = said.find((e) => /story|sea/i.test(e.text));
  const notedAfter = (entry) =>
    Boolean(entry) &&
    state.transcript.some(
      (e) =>
        e.speaker === 'system' &&
        e.text === 'Reply interrupted.' &&
        e.time > entry.time,
    );
  const failedAfter = (entry) =>
    Boolean(entry) &&
    state.transcript.some(
      (e) =>
        e.speaker === 'system' &&
        e.text !== 'Reply interrupted.' &&
        e.time > entry.time,
    );

  checks.taskTranscribed = Boolean(task);
  checks.acknowledgedOutLoud = Boolean(task) && spokenAfter(task.time);
  const agent = state.agents.find((a) => a.project === 'vo-sandbox');
  checks.agentCardInVoSandbox = Boolean(agent);
  checks.onlyVoSandboxAgents = state.agents.every(
    (a) => a.project === 'vo-sandbox',
  );
  // The agent's announcement: it finished (or stopped), it asks for an
  // approval, or, as a lead the user isn't talking to, it reported back (the
  // orchestrator then speaks the report). Done, stopped or a report is
  // spoken in the pause after the task, before the next turn; a request is
  // only chimed (the trace can't see that).
  const announcement = state.transcript.find(
    (e) =>
      e.speaker === 'system' &&
      (/^vo sandbox (is done|stopped with an error|wants to )/.test(e.text) ||
        /^.+ \(vo-sandbox\) reported back\.$/.test(e.text)),
  );
  const nextTurn =
    announcement && said.find((e) => e.time > announcement.time)?.time;
  checks.agentAnnounced = Boolean(announcement);
  checks.announcementSpokenOutLoud =
    Boolean(announcement) &&
    (announcement.text.startsWith('vo sandbox wants to ') ||
      events.some(
        ([t, name]) =>
          name === 'bot-started' &&
          t > announcement.time &&
          t < (nextTurn ?? Infinity),
      ));
  checks.questionTranscribed = Boolean(question);
  checks.summarySpoken = Boolean(question) && spokenAfter(question.time);
  if (BARGE_AFTER > 0) {
    checks.replyInterrupted = notedAfter(question);
    checks.storyCancelled = notedAfter(story) && !failedAfter(question);
    // Measure the barge-in from the question on: its runs are then the
    // question and the barge-in, as the analysis expects.
    // Up to the story request, so the story's own utterances don't count.
    const from = question ? question.time - origin - 15_000 : 0;
    const to = story ? story.time - origin - 6_000 : Infinity;
    const bargeIn = analyse(
      {
        samples: trace.samples.filter(([t]) => t >= from && t < to),
        events: trace.events.filter(([t]) => t >= from && t < to),
      },
      300,
      { speakingLevel: 0.02 },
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

  // The voice switch: off stops the voice process (and so the microphone),
  // on brings it back.
  checks.voiceProcessWhileOn = voiceProcesses() !== '';
  await evaluate('window.api.setVoice(false)');
  checks.voiceTurnsOff = Boolean(
    await waitFor(
      'voice to turn off',
      async () => {
        const now = await evaluate('window.api.getState()');
        return now.voice.status === 'stopped' && !now.voiceOn;
      },
      20_000,
    ),
  );
  checks.noVoiceProcessWhenOff = voiceProcesses() === '';
  await evaluate('window.api.setVoice(true)');
  checks.voiceTurnsBackOn = Boolean(
    await waitFor(
      'voice to come back',
      async () =>
        (await evaluate('window.api.getState()')).voice.status === 'ready',
      120_000,
    ),
  );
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
