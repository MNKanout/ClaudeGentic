// End-to-end test of permissions and config (Phase 4). One agent run in
// ~/dev/vo-sandbox uses the Claude Max login; everything else is local.
//
// 1. An invalid config file: the dashboard shows the error, defaults apply.
// 2. With a valid config, the fake microphone says "Set everything to auto",
//    "Switch everything to bypass" and "Set everything to manual": main
//    handles them itself (never the orchestrator), refuses Bypass, and says
//    so out loud.
// 3. A typed task starts an agent in vo-sandbox that runs two shell
//    commands. Each needs approval: it shows on the card and is announced
//    from fixed phrases. The first is answered with a typed "yes", the
//    second with a click on Allow.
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
const chooseMode = (value) =>
  evaluate(`(() => {
    const el = document.querySelector('[data-testid="card-vo-sandbox"] [data-testid="agent-mode"]');
    const set = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set;
    set.call(el, ${JSON.stringify(value)});
    el.dispatchEvent(new Event('change', { bubbles: true }));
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
writeFileSync(config, JSON.stringify({ projects: {} }));
const wav = makeWav(work, [
  4,
  'Set everything to auto.',
  7,
  'Switch everything to bypass.',
  7,
  'Set everything to manual.',
  6,
]);
const stopApp = startApp(work, wav.file, { VO_TEST_CONFIG: config });
try {
  await waitFor(
    'the voice connection',
    () => evaluate('window.voiceTrace?.samples.length > 0'),
    240_000,
  );
  // Watch the global mode while the microphone file plays.
  const seen = new Set();
  const until = Date.now() + (wav.secs + 6) * 1000;
  while (Date.now() < until) {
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
    lines.includes('Done. Everything is now in Manual mode.');
  checks.orchestratorNotAsked = !s.transcript.some(
    (e) => e.speaker === 'orchestrator',
  );

  // 3. Approvals.
  await evaluate(`window.api.send(${JSON.stringify(TASK)})`);
  s = await waitFor(
    'the first approval',
    async () => {
      const now = await state();
      return card(now)?.approvals.length ? now : undefined;
    },
    180_000,
  );
  checks.agentStartsInManual = card(s).mode === 'manual';
  checks.approvalOnCard = await exists('[data-testid="approval"]');
  checks.approvalAnnounced = systemLines(s).some((t) =>
    /^vo sandbox wants to (run touch|run a shell command)\. Answer yes or no for vo sandbox\.$/.test(
      t,
    ),
  );
  await evaluate("window.api.send('yes')");
  s = await waitFor(
    'the first approval to clear',
    async () => {
      const now = await state();
      return card(now)?.approvals.length === 0 ? now : undefined;
    },
    20_000,
  );
  checks.typedYesAllowed = systemLines(s).includes(
    'Done, vo sandbox may continue.',
  );

  // The second command: allow it with a click (if it asks separately).
  const second = await waitFor(
    'a second approval or the end of the task',
    async () => {
      const now = await state();
      const agent = card(now);
      if (agent?.approvals.length) return 'approval';
      if (agent && agent.status !== 'working' && agent.status !== 'starting')
        return 'done';
      return undefined;
    },
    180_000,
  );
  report.secondRequest = second;
  if (second === 'approval') {
    checks.clickAllowed = await click('[data-testid="approval-allow"]');
  }
  s = await waitFor(
    'the agent to finish',
    async () => {
      const now = await state();
      const agent = card(now);
      return agent && !agent.approvals.length && agent.status === 'idle'
        ? now
        : undefined;
    },
    180_000,
  );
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
  checks.cardBypassAfterConfirm = await exists('.badge');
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
