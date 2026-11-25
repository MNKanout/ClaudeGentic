// End-to-end test of permissions and config (Phase 4). One agent run in
// ~/dev/vo-sandbox uses the Claude Max login; everything else is local.
//
// 1. An invalid config file: the dashboard shows the error, defaults apply.
// 2. With a valid config, the fake microphone says "Set everything to auto",
//    "Switch everything to bypass" and "Set everything to manual": main
//    handles them itself (never the orchestrator), refuses Bypass, and says
//    so out loud.
// 3. A typed task starts an agent in vo-sandbox that runs two shell
//    commands. Each needs approval: it shows on the card and in the
//    transcript from fixed phrases, and is chimed, not read out. For each,
//    the microphone says "Allow vo sandbox." (the app reads that request
//    out) and then a bare "Yes." (which allows it).
// 4. The card's mode control: Accept edits, then Bypass (only after the
//    confirm step), then a typed "switch vo sandbox to manual". A typed
//    request for Bypass is refused.
//
// Usage: node scripts/permissions-e2e-test.mjs
import { execFileSync } from 'node:child_process';
import { existsSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  evaluate,
  makeWav,
  sleep,
  startApp,
  waitFor,
  workDir,
} from './test-app.mjs';

const SANDBOX = path.join(os.homedir(), 'dev', 'vo-sandbox');
const FILES = ['phase4-a.txt', 'phase4-b.txt'].map((f) =>
  path.join(SANDBOX, f),
);
const TASK =
  'Start an agent in vo-sandbox with this task: run these two shell commands ' +
  'one at a time, each in its own Bash call: "touch phase4-a.txt", then ' +
  '"touch phase4-b.txt". Then reply "done".';

const checks = {};
const report = {};
const state = () => evaluate('window.api.getState()');
const systemLines = (s) =>
  s.transcript.filter((e) => e.speaker === 'system').map((e) => e.text);
const card = (s) => s.agents.find((a) => a.project === 'vo-sandbox');

// React listens for 'change' on the select; set its value the native way.
// Controls drawer starts collapsed in the UI, so open it first if needed.
// React draws the opened drawer after the click, so wait for the select.
const chooseMode = (value) =>
  evaluate(`(async () => {
    // Cards are in the Agents view.
    if (!document.querySelector('[data-testid="card-vo-sandbox"]')) {
      document.querySelector('[data-testid="view-agents"]')?.click();
      await new Promise((r) => setTimeout(r, 100));
    }
    const card = document.querySelector('[data-testid="card-vo-sandbox"]');
    if (!card) return false;
    if (!card.querySelector('[data-testid="agent-mode"]')) {
      card.querySelector('[data-testid="toggle-controls"]')?.click();
    }
    let el = null;
    for (let i = 0; i < 20 && !el; i++) {
      el = card.querySelector('[data-testid="agent-mode"]');
      if (!el) await new Promise((r) => setTimeout(r, 50));
    }
    if (!el) return false;
    // The mode dropdown: open it, then click the choice, as a person would.
    el.click();
    await new Promise((r) => setTimeout(r, 50));
    const option = card.querySelector(
      '[data-testid="agent-mode-option-' + ${JSON.stringify(value)} + '"]',
    );
    if (!option) return false;
    option.click();
    return true;
  })()`);
const click = (selector) =>
  evaluate(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return false;
    el.click();
    return true;
  })()`);
const exists = (selector) =>
  evaluate(`Boolean(document.querySelector(${JSON.stringify(selector)}))`);
// The Agents view as cards (the Flow is the default): the card's approvals
// and Controls are checked below. Returns the view the user had saved, which
// the end of the run puts back (the test app shares the real profile).
const showCards = () =>
  evaluate(`(async () => {
    const saved = localStorage.getItem('vo-agents-cards');
    document.querySelector('[data-testid="view-agents"]')?.click();
    await new Promise((r) => setTimeout(r, 100));
    document.querySelector('[data-testid="agents-as-cards"]')?.click();
    await new Promise((r) => setTimeout(r, 100));
    return saved;
  })()`);

function appProcessesLeft() {
  try {
    return execFileSync(
      'pgrep',
      ['-fl', '[v]oice-orchestrator/(voice|node_modules/electron)'],
      {
        encoding: 'utf8',
      },
    ).trim();
  } catch {
    return '';
  }
}

for (const file of FILES) rmSync(file, { force: true });

// --- 1. An invalid config file --------------------------------------------
{
  const work = workDir('perm-config');
  const config = path.join(work, 'config.json');
  writeFileSync(config, JSON.stringify({ defaultPermissionMode: 'bypass' }));
  const wav = makeWav(work, [1]);
  const stop = startApp(work, wav.file, { VO_TEST_CONFIG: config });
  try {
    const s = await waitFor('the window', state, 120_000);
    checks.invalidConfigShown =
      typeof s.configError === 'string' &&
      s.configError.includes('defaultPermissionMode') &&
      (await waitFor(
        'the config error on screen',
        () => exists('[data-testid="config-error"]'),
        20_000,
      ));
    checks.invalidConfigUsesDefaults = s.globalMode === 'manual';
  } catch (err) {
    report.configError = String(err);
  } finally {
    stop();
  }
  await sleep(5000);
}

// --- 2-4. The main run ---------------------------------------------------------
const work = workDir('permissions-e2e');
const config = path.join(work, 'config.json');
// The one project the app knows: the sandbox folder.
writeFileSync(config, JSON.stringify({ projects: [{ path: SANDBOX }] }));
const wav = makeWav(work, [
  4,
  'Set everything to auto.',
  7,
  'Switch everything to bypass.',
  7,
  'Set everything to manual.',
  40,
  'Allow vo sandbox.',
  10,
  'Yes.',
  12,
  'Allow vo sandbox.',
  10,
  'Yes.',
  8,
]);
const stopApp = startApp(work, wav.file, { VO_TEST_CONFIG: config });
let savedView;
try {
  await waitFor(
    'the voice connection',
    () => evaluate('window.voiceTrace?.samples.length > 0'),
    240_000,
  );
  // The microphone file starts with the connection.
  const started = Date.now();
  // Watch the global mode while the mode commands play.
  const seen = new Set();
  const modesDone = started + (wav.starts[2].atSecs + 10) * 1000;
  while (Date.now() < modesDone) {
    seen.add((await state()).globalMode);
    await sleep(250);
  }
  let s = await state();
  const lines = systemLines(s);
  checks.voiceGlobalAuto = seen.has('auto');
  checks.voiceBypassRefused = lines.includes(
    'Bypass can only be set by clicking the card.',
  );
  checks.voiceGlobalBackToManual =
    s.globalMode === 'manual' &&
    lines.includes('Done. The global mode is now Manual.');
  checks.orchestratorNotAsked = !s.transcript.some(
    (e) => e.speaker === 'orchestrator',
  );

  // 3. Approvals, answered by the microphone.
  await evaluate(`window.api.send(${JSON.stringify(TASK)})`);
  s = await waitFor(
    'the first approval',
    async () => {
      const now = await state();
      return card(now)?.approvals.length ? now : undefined;
    },
    (wav.starts[3].atSecs - 2) * 1000 - (Date.now() - started),
  );
  checks.agentStartsInManual = card(s).mode === 'manual';
  savedView = await showCards();
  checks.approvalOnCard =
    (await exists('[data-testid="approval"]')) &&
    (
      await evaluate(
        `document.querySelector('[data-testid="approval-full"]')?.textContent`,
      )
    )?.startsWith('touch phase4-a.txt');
  checks.approvalAnnounced = systemLines(s).some((t) =>
    /^vo sandbox wants to (run touch|run a shell command)\.$/.test(t),
  );
  // Let the rest of the microphone file play, and the agent finish.
  await sleep(Math.max(0, started + (wav.secs + 4) * 1000 - Date.now()));
  s = await waitFor(
    'the agent to finish',
    async () => {
      const now = await state();
      const agent = card(now);
      return agent && !agent.approvals.length && agent.status === 'idle'
        ? now
        : undefined;
    },
    120_000,
  );
  // Each spoken answer, and what the app said right after it.
  const answers = s.transcript.flatMap((e, i) =>
    e.speaker === 'you' && e.via === 'voice'
      ? [[e.text, s.transcript[i + 1]?.text]]
      : [],
  );
  report.spokenAnswers = answers;
  const allowedTouch = (reply) =>
    /^Done, vo sandbox may run (touch|a shell command)\.$/.test(reply ?? '');
  // "Allow vo sandbox." for a request not heard yet reads it out...
  checks.spokenNamedReadsOut = answers.some(
    ([said, reply]) =>
      /^allow/i.test(said) &&
      /^vo sandbox wants to (run touch|run a shell command)\. Answer yes or no for vo sandbox\.$/.test(
        reply ?? '',
      ),
  );
  // ...and the bare "Yes." after it allows it, both times.
  checks.spokenYesAllowed =
    answers.filter(
      ([said, reply]) => /^yes\W*$/i.test(said) && allowedTouch(reply),
    ).length === 2;
  checks.commandsRan = FILES.every((file) => existsSync(file));

  // 4. The card's mode control.
  await chooseMode('acceptEdits');
  s = await waitFor(
    'Accept edits',
    async () => {
      const now = await state();
      return card(now)?.mode === 'acceptEdits' ? now : undefined;
    },
    10_000,
  );
  checks.cardAcceptEdits = card(s).modeSource === 'agent';
  await chooseMode('bypass');
  await sleep(500);
  checks.bypassNeedsConfirm =
    (await exists('[data-testid="bypass-confirm"]')) &&
    card(await state()).mode === 'acceptEdits';
  await click('[data-testid="bypass-yes"]');
  s = await waitFor(
    'Bypass',
    async () => {
      const now = await state();
      return card(now)?.mode === 'bypass' ? now : undefined;
    },
    10_000,
  );
  checks.cardBypassAfterConfirm = await exists(
    '[data-testid="bypass-badge"], .badge',
  );
  await evaluate("window.api.send('switch vo sandbox to bypass')");
  await evaluate("window.api.send('switch vo sandbox to manual')");
  s = await waitFor(
    'Manual by typing',
    async () => {
      const now = await state();
      return card(now)?.mode === 'manual' ? now : undefined;
    },
    10_000,
  );
  await sleep(2000);
  s = await state();
  const agent = card(s);
  checks.typedBypassRefused =
    systemLines(s).filter(
      (t) => t === 'Bypass can only be set by clicking the card.',
    ).length >= 2;
  checks.liveSwitchesWorked =
    agent.status === 'idle' &&
    !agent.activity.some((e) => /Could not switch|Stopped/.test(e.text));

  const start = s.transcript[0]?.time ?? 0;
  report.transcript = s.transcript.map((e) => [
    Math.round((e.time - start) / 100) / 10,
    e.speaker + (e.via ? ' (spoken)' : ''),
    e.text,
  ]);
  report.activity = agent.activity.map((e) => e.text);
} catch (err) {
  report.error = String(err);
} finally {
  if (savedView !== undefined)
    await evaluate(
      savedView === null
        ? `localStorage.removeItem('vo-agents-cards')`
        : `localStorage.setItem('vo-agents-cards', ${JSON.stringify(savedView)})`,
    ).catch(() => {});
  stopApp();
  for (const file of FILES) rmSync(file, { force: true });
}
await sleep(8000);
report.processesLeft = appProcessesLeft();
checks.noProcessesLeft = report.processesLeft === '';
const passed =
  !report.error && !report.configError && Object.values(checks).every(Boolean);
console.log(
  JSON.stringify(
    { verdict: passed ? 'pass' : 'fail', checks, ...report, work },
    null,
    2,
  ),
);
process.exit(passed ? 0 : 1);
