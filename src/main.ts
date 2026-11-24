import {
  app,
  BrowserWindow,
  dialog,
  type IpcMainEvent,
  ipcMain,
  session,
  systemPreferences,
} from 'electron';
import { readdirSync, realpathSync } from 'node:fs';
import path from 'node:path';
import started from 'electron-squirrel-startup';
import type { McpSdkServerConfigWithInstance } from '@anthropic-ai/claude-agent-sdk';
import {
  type AppState,
  type AuthState,
  EFFORT_LEVELS,
  type EffortLevel,
  MODES,
  type Mode,
  type ModelOption,
  PROVIDERS,
  type Provider,
  type TranscriptEntry,
} from './shared/types';
import {
  fallbackModels,
  findModelOption,
  supportedEffortsFor,
} from './shared/models';
import { AgentManager, type Outcome, type QueryFn } from './main/agentManager';
import { createAntigravityQueryFn } from './main/antigravity';
import {
  antigravityPaidSettings,
  checkAntigravityAuth,
  checkClaudeAuth,
  signInAntigravity,
  signInClaude,
  signOutAntigravity,
  signOutClaude,
} from './main/auth';
import { Commands } from './main/commands';
import {
  type Config,
  ModelName,
  SettingsUpdateSchema,
  antigravityDataDir,
  applyProviderModelUpdate,
  claudeDataDir,
  linkUserClaudeMd,
  configPath,
  expandHome,
  loadConfig,
  providerModelConfig,
  saveConfig,
} from './main/config';
import { type McpHttpServer, startMcpHttpServer } from './main/mcpHttp';
import { Orchestrator } from './main/orchestrator';
import { LINES, checkWorkspace } from './main/permissions';
import { loadSdk } from './main/sdk';
import { type AppPage, appOrigin, isAppOrigin, isAppUrl } from './main/appUrl';
import { TOOL_SERVER, buildToolServer, createToolHandlers } from './main/tools';
import { Conversation } from './main/conversation';
import { VoiceBridge } from './main/voiceBridge';
import { VoiceProcess } from './main/voiceProcess';

// Handle creating/removing shortcuts on Windows when installing/uninstalling.
if (started) {
  app.quit();
}

// WebRTC media to the voice process stays on 127.0.0.1 (it offers only a
// loopback candidate), so let the window use loopback candidates too. Hiding
// local addresses behind mDNS names is pointless here and would make Chromium
// listen on UDP 5353 on every network interface.
app.commandLine.appendSwitch('allow-loopback-in-peer-connection');
const disabledFeatures = ['WebRtcHideLocalIpsWithMdns'];

// Automated tests only: feed a WAV file in as the microphone, so no real mic
// (and no macOS permission prompt) is involved. Never set in normal use.
const TEST_AUDIO = process.env.VO_TEST_FAKE_AUDIO;
const TEST_MODE = Boolean(TEST_AUDIO);
if (TEST_AUDIO) {
  app.commandLine.appendSwitch('use-fake-device-for-media-stream');
  app.commandLine.appendSwitch('use-fake-ui-for-media-stream');
  app.commandLine.appendSwitch('use-file-for-fake-audio-capture', TEST_AUDIO);
  // The sandboxed audio service cannot read the WAV file otherwise.
  disabledFeatures.push('AudioServiceSandbox');
  if (process.env.VO_TEST_MUTE_OUTPUT)
    app.commandLine.appendSwitch('mute-audio');
}
// One switch: a second disable-features would replace the first.
app.commandLine.appendSwitch('disable-features', disabledFeatures.join(','));

// Read at startup. The Settings panel saves its changes back; most other
// fields take effect when the app restarts. Automated tests may point at
// their own config file.
const CONFIG_FILE = (TEST_MODE && process.env.VO_TEST_CONFIG) || configPath();
const APP_DIR = path.dirname(CONFIG_FILE);
const CLAUDE_DIR = claudeDataDir(APP_DIR);
const AGY_DIR = antigravityDataDir(APP_DIR);
const loaded = loadConfig(CONFIG_FILE);
let config: Config = loaded.config;
let configError = loaded.error;
// The folder agents work in, and the only one they can reach.
const workspace = () => expandHome(config.workspace);
const MAX_TRANSCRIPT = 200;

let mainWindow: BrowserWindow | undefined;
let manager: AgentManager | undefined;
let orchestrator: Orchestrator | undefined;
let mcpHttp: McpHttpServer | undefined;
let voice: VoiceProcess | undefined;
let auth: AuthState = { status: 'checking' };
let coreBridgeCleanup: (() => void) | undefined;
// Whether the user turned voice on. It starts off: the microphone is not
// opened and the voice process (about 2 GB of speech models) is not running
// until they do. Automated tests start with it on, for their fake mic.
let voiceOn = false;
// Set once the app is quitting: voice is never started again after that.
let quitting = false;
let conversation: Conversation | undefined;
let commands: Commands | undefined;
// The control channel to the voice process (transcripts in, speech out).
const bridge = new VoiceBridge();
// Barge-in test only: repeat each spoken turn instead of asking Claude, so the
// whole voice path is exercised without touching the Max plan.
const TEST_ECHO = TEST_MODE && Boolean(process.env.VO_TEST_ECHO);
if (TEST_ECHO)
  bridge.on('transcript', (text: string, epoch: number) =>
    bridge.say(text, epoch),
  );
const transcript: TranscriptEntry[] = [];
// The agent the user clicked: what they say or type goes to it instead of
// the orchestrator, until they clear it.
let target: string | undefined;
// The orchestrator's tools, also used for Start again on a stopped card.
let toolHandlers: ReturnType<typeof createToolHandlers> | undefined;
let availableModels: ModelOption[] = [];
let projectsList: string[] = [];

function activeProvider(): Provider {
  return auth.provider ?? config.provider ?? 'claude';
}

function readWorkspaceProjects(): string[] {
  const dir = workspace();
  if (checkWorkspace(dir, undefined, APP_DIR)) return [];
  try {
    const entries = readdirSync(dir, { withFileTypes: true });
    return entries
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
      .map((entry) => entry.name)
      .filter((name) => !TEST_MODE || name === 'vo-sandbox')
      .sort();
  } catch {
    return [];
  }
}

function refreshProjects(shouldBroadcast = false): string[] {
  const next = readWorkspaceProjects();
  const changed =
    next.length !== projectsList.length ||
    next.some((name, i) => name !== projectsList[i]);
  projectsList = next;
  if (changed && shouldBroadcast) broadcast();
  return projectsList;
}

function buildContextSnapshot(): string {
  const projects = refreshProjects(true);
  const agents = manager?.list() ?? [];
  const agentSummary =
    agents.length === 0
      ? 'none'
      : agents
          .map((a) => {
            const waiting = a.approvals.length
              ? `, waiting ${a.approvals.length} approval`
              : '';
            const taskPart = a.task ? `, "${a.task}"` : '';
            return `${a.id} (${a.status}${waiting}${taskPart})`;
          })
          .join('; ');
  return `[Context: Workspace ${workspace()}; projects: ${projects.join(', ') || 'none'}; active subagents: ${agentSummary}]`;
}

refreshProjects(false);

function state(): AppState {
  const provider = activeProvider();
  const modelCfg = providerModelConfig(config, provider);
  return {
    auth,
    projects: projectsList,
    agents: manager?.list() ?? [],
    transcript,
    orchestratorBusy: orchestrator?.isBusy() ?? false,
    voice: voice?.state ?? { status: 'stopped' },
    voiceOn,
    globalMode: manager?.getGlobalMode() ?? config.defaultPermissionMode,
    availableModels:
      availableModels.length > 0 ? availableModels : fallbackModels(provider),
    orchestratorModel: orchestrator
      ? orchestrator.getModel()
      : modelCfg.orchestratorModel,
    orchestratorEffort: orchestrator
      ? orchestrator.getEffort()
      : modelCfg.orchestratorEffort,
    settings: {
      maxAgents: config.maxAgents,
      workspace: workspace(),
      orchestratorModel: modelCfg.orchestratorModel,
      ...(modelCfg.orchestratorEffort
        ? { orchestratorEffort: modelCfg.orchestratorEffort }
        : {}),
      ...(modelCfg.agentModel ? { agentModel: modelCfg.agentModel } : {}),
      ...(modelCfg.agentEffort ? { agentEffort: modelCfg.agentEffort } : {}),
    },
    ...(target ? { target } : {}),
    ...(configError ? { configError } : {}),
  };
}

function broadcast(): void {
  mainWindow?.webContents.send('state', state());
}

function addTranscript(
  speaker: TranscriptEntry['speaker'],
  text: string,
  via?: TranscriptEntry['via'],
  tone?: TranscriptEntry['tone'],
): void {
  transcript.push({
    time: Date.now(),
    speaker,
    text,
    ...(via ? { via } : {}),
    ...(tone ? { tone } : {}),
  });
  if (transcript.length > MAX_TRANSCRIPT) transcript.shift();
  broadcast();
}

async function stopCore(reason = 'Stopped.'): Promise<void> {
  target = undefined;
  availableModels = [];
  conversation?.dispose();
  conversation = undefined;
  commands = undefined;
  orchestrator?.close();
  orchestrator = undefined;
  manager?.stopAll(reason);
  manager?.closeAll();
  manager = undefined;
  await mcpHttp?.close();
  mcpHttp = undefined;
  coreBridgeCleanup?.();
  coreBridgeCleanup = undefined;
}

// Build the agent manager and orchestrator for the signed-in provider.
async function startCore(provider: Provider): Promise<void> {
  await stopCore('Stopped: restarting.');
  refreshProjects(false);
  const projectModes = Object.fromEntries(
    Object.entries(config.projects).map(([name, p]) => [
      name,
      p.permissionMode,
    ]),
  );

  const modelCfg = providerModelConfig(config, provider);
  const agentModel = () => providerModelConfig(config, provider).agentModel;
  const agentEffort = () => providerModelConfig(config, provider).agentEffort;
  const supportedEfforts = (model?: string) => {
    const models =
      availableModels.length > 0 ? availableModels : fallbackModels(provider);
    if (!model) return supportedEffortsFor(models, undefined);
    return findModelOption(models, model)
      ? supportedEffortsFor(models, model)
      : undefined;
  };

  if (provider === 'claude') {
    // App agents follow the user's global CLAUDE.md, as Claude Code does.
    try {
      linkUserClaudeMd(CLAUDE_DIR);
    } catch {
      // Not fatal: agents still run, just without those instructions.
    }
    const sdk = await loadSdk();
    const queryFn = sdk.query as unknown as QueryFn;
    manager = new AgentManager(queryFn, {
      globalMode: config.defaultPermissionMode,
      projectModes,
      // Agents may not touch the app folder (config or standalone logins).
      protectedDir: APP_DIR,
      claudeConfigDir: CLAUDE_DIR,
      provider: 'claude',
      maxAgents: () => config.maxAgents,
      agentModel,
      agentEffort,
      supportedEfforts,
    });
    const handlers = (toolHandlers = createToolHandlers(
      manager,
      workspace,
      TEST_MODE ? ['vo-sandbox'] : undefined,
    ));
    orchestrator = new Orchestrator(
      queryFn,
      buildToolServer(sdk, handlers),
      modelCfg.orchestratorModel,
      undefined,
      CLAUDE_DIR,
      'claude',
      modelCfg.orchestratorEffort,
      buildContextSnapshot,
    );
  } else {
    const workerQueryFn = createAntigravityQueryFn({
      antigravityDir: AGY_DIR,
      protectedDir: APP_DIR,
    });
    manager = new AgentManager(workerQueryFn, {
      globalMode: config.defaultPermissionMode,
      projectModes,
      protectedDir: APP_DIR,
      provider: 'antigravity',
      billing: (cwd) => antigravityPaidSettings(AGY_DIR, cwd),
      rules: () => ({ deny: [], ask: [] }),
      maxAgents: () => config.maxAgents,
      agentModel,
      agentEffort,
      supportedEfforts,
    });
    const handlers = (toolHandlers = createToolHandlers(
      manager,
      workspace,
      TEST_MODE ? ['vo-sandbox'] : undefined,
    ));
    mcpHttp = await startMcpHttpServer(handlers);
    const orchQueryFn = createAntigravityQueryFn({
      antigravityDir: AGY_DIR,
      mcpServer: { url: mcpHttp.url, secret: mcpHttp.secret },
      protectedDir: APP_DIR,
    });
    const dummyServer = {
      type: 'sdk',
      name: TOOL_SERVER,
    } as unknown as McpSdkServerConfigWithInstance;
    orchestrator = new Orchestrator(
      orchQueryFn,
      dummyServer,
      modelCfg.orchestratorModel,
      () => antigravityPaidSettings(AGY_DIR),
      undefined,
      'antigravity',
      modelCfg.orchestratorEffort,
      buildContextSnapshot,
    );
  }

  manager.on('change', broadcast);
  // The global mode (from the dashboard or by voice) is the next start's.
  manager.on('global-mode', (mode: Config['defaultPermissionMode']) =>
    updateConfig({ defaultPermissionMode: mode }),
  );
  commands = new Commands(
    manager,
    {
      say: (text, options) => bridge.say(text, bridge.latestEpoch, options),
      epoch: () => bridge.latestEpoch,
    },
    (text, tone) => addTranscript('system', text, undefined, tone),
    undefined,
    {
      listProjects: () => refreshProjects(true),
      hasTarget: () => Boolean(target),
    },
  );
  manager.on('approval', (project, approval) =>
    commands?.announce(project, approval),
  );
  // The voice process speaks prompts only once the user is quiet, and says
  // when: only then can a prompt be answered by voice.
  const onSpoken = (id: string, epoch: number) => commands?.spoken(id, epoch);
  // If the voice process went away, a prompt may not have been heard: a
  // bare yes must not answer it (named answers and clicks still work).
  const onVoiceLost = () => commands?.voiceLost();
  // Voice is back: ask again about requests that were never heard.
  const onVoiceBack = () => commands?.voiceBack();
  bridge.on('spoken', onSpoken);
  bridge.on('disconnected', onVoiceLost);
  bridge.on('session-lost', onVoiceLost);
  bridge.on('session-up', onVoiceBack);
  coreBridgeCleanup = () => {
    bridge.off('spoken', onSpoken);
    bridge.off('disconnected', onVoiceLost);
    bridge.off('session-lost', onVoiceLost);
    bridge.off('session-up', onVoiceBack);
  };

  // A short announcement when an agent finishes, never its own words.
  manager.on('finished', (project: string, outcome: Outcome) =>
    outcome === 'done'
      ? commands?.notify(LINES.finished(project))
      : commands?.notify(LINES.failed(project), 'error'),
  );
  orchestrator.on('reply', (text: string) =>
    addTranscript('orchestrator', text),
  );
  orchestrator.on('failure', (text: string) =>
    addTranscript('system', text, undefined, 'error'),
  );
  orchestrator.on('busy', broadcast);
  orchestrator.on('models', (models: ModelOption[]) => {
    availableModels = models;
    broadcast();
  });
  orchestrator.on('model-change', broadcast);
  if (!TEST_ECHO) {
    const agents = manager;
    conversation = new Conversation(
      orchestrator,
      bridge,
      addTranscript,
      commands,
      {
        current: () => target,
        send: (project, text) => {
          if (!agents.isRunning(project)) return false;
          agents.send(project, text, true);
          return true;
        },
      },
    );
    orchestrator.start();
  }
  broadcast();
}

// Save a change to the config file and show it. A file that failed to load is
// left alone: saving would replace whatever the user wrote in it. Returns
// whether the change was made.
function updateConfig(change: Partial<Config>): boolean {
  if (loaded.error) {
    configError = `${loaded.error} Settings can't be saved until the file is fixed.`;
    broadcast();
    return false;
  }
  const next = { ...config, ...change };
  // An automated test without its own config file never touches the real one.
  if (TEST_MODE && !process.env.VO_TEST_CONFIG) {
    config = next;
    broadcast();
    return true;
  }
  try {
    saveConfig(next, CONFIG_FILE);
    config = next;
    return true;
  } catch (err) {
    configError = `Could not save ${CONFIG_FILE}: ${err instanceof Error ? err.message : String(err)}`;
    return false;
  } finally {
    broadcast();
  }
}

let authEpoch = 0;
let coreReady: Promise<void> = Promise.resolve();

// Serialize all auth and core transitions with a monotonic generation counter
// so overlapping clicks or slow probes can never write stale state or start
// the wrong provider.
function enqueueAuthTransition(
  fn: (epoch: number) => Promise<void>,
): Promise<void> {
  const epoch = ++authEpoch;
  const next = coreReady.then(() => fn(epoch));
  coreReady = next.catch(() => {});
  return next;
}

function initAuthAndCore(): Promise<void> {
  return enqueueAuthTransition(async (epoch) => {
    try {
      if (TEST_MODE) {
        const provider = config.provider ?? 'claude';
        if (epoch !== authEpoch) return;
        auth = { status: 'signed-in', provider, plan: 'Test Mode' };
        await startCore(provider);
        return;
      }
      if (!config.provider) {
        if (epoch !== authEpoch) return;
        auth = { status: 'signed-out' };
        broadcast();
        return;
      }
      const provider = config.provider;
      auth = { status: 'checking', provider };
      broadcast();
      const checked =
        provider === 'claude'
          ? await checkClaudeAuth({ claudeConfigDir: CLAUDE_DIR })
          : await checkAntigravityAuth({ antigravityDir: AGY_DIR });
      if (epoch !== authEpoch) return;
      auth = checked;
      if (checked.status === 'signed-in') {
        await startCore(provider);
      } else {
        broadcast();
      }
    } catch (err) {
      if (epoch !== authEpoch) return;
      auth = {
        provider: config.provider,
        status: 'error',
        error: err instanceof Error ? err.message : String(err),
      };
      broadcast();
      addTranscript(
        'system',
        `Could not start: ${err instanceof Error ? err.message : String(err)}`,
        undefined,
        'error',
      );
    }
  });
}

void initAuthAndCore();

// Only the app's own window gets the state or the voice secret.
ipcMain.handle('get-state', (event) => (fromApp(event) ? state() : undefined));
ipcMain.handle('voice-connect-info', (event) =>
  fromApp(event) ? voice?.connectInfo() : undefined,
);
ipcMain.on('test-mode', (event) => {
  event.returnValue = TEST_MODE;
});
// Only the app's own window may act for the user.
function fromApp(event: { sender: IpcMainEvent['sender'] }): boolean {
  return event.sender === mainWindow?.webContents;
}

function isMode(value: unknown): value is Mode {
  return (
    typeof value === 'string' && (MODES as readonly string[]).includes(value)
  );
}

function isProvider(value: unknown): value is Provider {
  return (
    typeof value === 'string' &&
    (PROVIDERS as readonly string[]).includes(value)
  );
}

function isEffort(value: unknown): value is EffortLevel {
  return (
    typeof value === 'string' &&
    (EFFORT_LEVELS as readonly string[]).includes(value)
  );
}

function isValidModelInput(value: unknown): value is string | null | undefined {
  if (value === null || value === undefined || value === '') return true;
  return ModelName.safeParse(value).success;
}

function isValidEffortInput(
  value: unknown,
): value is EffortLevel | null | undefined {
  return value === null || value === undefined || isEffort(value);
}

ipcMain.handle('sign-in', async (event, provider: unknown) => {
  if (!fromApp(event) || !isProvider(provider)) return;
  if (auth.status === 'signing-in') return;
  await enqueueAuthTransition(async (epoch) => {
    if (epoch !== authEpoch) return;
    await stopCore('Stopped: signing in.');
    if (epoch !== authEpoch) return;
    auth = { provider, status: 'signing-in' };
    broadcast();
    try {
      const res =
        provider === 'claude'
          ? await signInClaude({ claudeConfigDir: CLAUDE_DIR })
          : await signInAntigravity({ antigravityDir: AGY_DIR });
      if (epoch !== authEpoch) return;
      auth = res;
      if (res.status === 'signed-in') {
        updateConfig({ provider });
        await startCore(provider);
      }
    } catch (err) {
      if (epoch !== authEpoch) return;
      auth = {
        provider,
        status: 'error',
        error: err instanceof Error ? err.message : String(err),
      };
    } finally {
      if (epoch === authEpoch) broadcast();
    }
  });
});

ipcMain.handle('switch-provider', async (event, provider: unknown) => {
  if (!fromApp(event) || !isProvider(provider)) return;
  if (auth.status === 'signing-in') return;
  if (auth.provider === provider && auth.status === 'signed-in') return;
  await enqueueAuthTransition(async (epoch) => {
    if (epoch !== authEpoch) return;
    await stopCore('Stopped: provider changed.');
    if (epoch !== authEpoch) return;
    auth = { provider, status: 'checking' };
    broadcast();
    try {
      const checked =
        provider === 'claude'
          ? await checkClaudeAuth({ claudeConfigDir: CLAUDE_DIR })
          : await checkAntigravityAuth({ antigravityDir: AGY_DIR });
      if (epoch !== authEpoch) return;
      auth = checked;
      if (checked.status === 'signed-in') {
        updateConfig({ provider });
        await startCore(provider);
      }
    } catch (err) {
      if (epoch !== authEpoch) return;
      auth = {
        provider,
        status: 'error',
        error: err instanceof Error ? err.message : String(err),
      };
    } finally {
      if (epoch === authEpoch) broadcast();
    }
  });
});

ipcMain.handle('sign-out', async (event) => {
  if (!fromApp(event)) return;
  const current = auth.provider ?? config.provider;
  // Immediately mark signed-out so any in-flight checking/signing-in probe
  // knows it has been superseded when authEpoch bumps.
  auth = { status: 'signed-out' };
  broadcast();
  await enqueueAuthTransition(async (epoch) => {
    if (epoch !== authEpoch) return;
    await stopCore('Stopped: signed out.');
    if (epoch !== authEpoch) return;
    try {
      if (current === 'claude') {
        await signOutClaude({ claudeConfigDir: CLAUDE_DIR });
      } else if (current === 'antigravity') {
        await signOutAntigravity({ antigravityDir: AGY_DIR });
      }
    } catch {
      // Best-effort sign-out; clear local provider state either way.
    }
    if (epoch !== authEpoch) return;
    updateConfig({ provider: undefined });
    auth = { status: 'signed-out' };
    broadcast();
  });
});

// The global switch on the dashboard. Bypass is never global.
ipcMain.on('set-global-mode', (event, mode: unknown) => {
  if (!fromApp(event) || !isMode(mode) || mode === 'bypass') return;
  manager?.setGlobalMode(mode);
});

// The Settings panel. Only the fields it may change, each checked.
ipcMain.on('save-settings', (event, change: unknown) => {
  if (!fromApp(event)) return;
  const parsed = SettingsUpdateSchema.safeParse(change);
  if (!parsed.success) return;
  const provider = activeProvider();
  const patch = applyProviderModelUpdate(provider, parsed.data);
  if (!updateConfig(patch)) return;
  if (
    parsed.data.orchestratorModel !== undefined ||
    parsed.data.orchestratorEffort !== undefined
  ) {
    const modelCfg = providerModelConfig(config, provider);
    const nextModel =
      parsed.data.orchestratorModel !== undefined
        ? modelCfg.orchestratorModel
        : (orchestrator?.getModel() ?? modelCfg.orchestratorModel);
    const nextEffort =
      parsed.data.orchestratorEffort !== undefined
        ? (modelCfg.orchestratorEffort ?? null)
        : undefined;
    void orchestrator?.setModel(nextModel, nextEffort);
  }
});

// Live orchestrator model/effort switch from the chat bar.
ipcMain.on(
  'set-orchestrator-model',
  (event, model: unknown, effort: unknown) => {
    if (!fromApp(event)) return;
    if (!isValidModelInput(model) || !isValidEffortInput(effort)) return;
    const resolvedModel =
      typeof model === 'string' && model
        ? model
        : providerModelConfig(config, activeProvider()).orchestratorModel;
    void orchestrator?.setModel(resolvedModel, effort);
  },
);

// Live agent model/effort switch from an agent card or the chat bar.
ipcMain.on(
  'set-agent-model',
  (event, project: unknown, model: unknown, effort: unknown) => {
    if (!fromApp(event) || typeof project !== 'string') return;
    if (!isValidModelInput(model) || !isValidEffortInput(effort)) return;
    try {
      manager?.setAgentModel(
        project,
        typeof model === 'string' && model ? model : undefined,
        effort,
      );
    } catch {
      // The card is gone; nothing to change.
    }
  },
);

function realFolder(dir: string): string | undefined {
  try {
    return realpathSync(dir);
  } catch {
    return undefined;
  }
}

// "Change folder…" in Settings: the user picks the workspace in the Mac's own
// folder dialog (the window never sends a path). Running agents are stopped:
// their folders may be outside the new one. Returns why a folder was refused.
ipcMain.handle('pick-workspace', async (event) => {
  if (!fromApp(event) || !mainWindow) return undefined;
  const picked = await dialog.showOpenDialog(mainWindow, {
    title: 'Choose the folder agents can work in',
    defaultPath: workspace(),
    properties: ['openDirectory', 'createDirectory'],
  });
  const chosen = picked.filePaths[0];
  if (picked.canceled || !chosen) return undefined;
  const problem = checkWorkspace(chosen, undefined, path.dirname(CONFIG_FILE));
  if (problem) return problem;
  const real = realpathSync(chosen);
  if (real === realFolder(workspace())) return undefined;
  if (updateConfig({ workspace: real })) {
    refreshProjects(false);
    manager?.stopAll('Stopped: the workspace folder changed.');
    target = undefined;
    broadcast();
  }
  return undefined;
});

// A card's mode control: a mode, or null for the project's or global mode.
// Bypass only when the user confirmed it on the card.
ipcMain.on(
  'set-agent-mode',
  (event, project: unknown, mode: unknown, confirmed: unknown) => {
    if (!fromApp(event) || typeof project !== 'string') return;
    if (mode !== null && !isMode(mode)) return;
    if (mode === 'bypass' && confirmed !== true) return;
    // Back to a default that is Bypass (from the config file) needs the
    // same confirm step.
    if (
      mode === null &&
      manager?.get(project)?.defaultMode === 'bypass' &&
      confirmed !== true
    )
      return;
    try {
      manager?.setAgentMode(project, mode ?? undefined, 'click');
    } catch {
      // The card is gone; nothing to change.
    }
  },
);

// Allow or Deny on a card.
ipcMain.on(
  'answer-approval',
  (event, project: unknown, id: unknown, allow: unknown) => {
    if (!fromApp(event)) return;
    if (typeof project !== 'string' || typeof id !== 'string') return;
    if (typeof allow !== 'boolean') return;
    manager?.answer(project, id, allow);
  },
);

// A click on a card talks to that agent; null (or a click on the targeted
// card) goes back to the orchestrator. Only the window sets it, never voice.
ipcMain.on('set-target', (event, agentId: unknown) => {
  if (!fromApp(event)) return;
  if (agentId === null) target = undefined;
  else if (typeof agentId === 'string') {
    // A stopped agent is read-only, like an archived session: nothing can
    // be sent to it.
    if (!manager?.isRunning(agentId)) return;
    target = agentId;
  } else return;
  broadcast();
});

// Start a new parallel task subagent inside a project folder from the UI.
ipcMain.on(
  'start-task',
  async (
    event,
    project: unknown,
    task: unknown,
    model: unknown,
    effort: unknown,
  ) => {
    if (!fromApp(event)) return;
    if (typeof project !== 'string' || typeof task !== 'string') return;
    const trimmedTask = task.trim();
    if (!trimmedTask) return;
    if (!isValidModelInput(model) || !isValidEffortInput(effort)) return;
    await coreReady;
    if (!manager) return;
    try {
      const root = workspace();
      const problem = checkWorkspace(root, undefined, APP_DIR);
      if (problem) {
        addTranscript('system', problem, undefined, 'error');
        return;
      }
      const projects = refreshProjects(true);
      const wanted = project.trim().toLowerCase();
      const folder = realpathSync(root);
      let resolvedProject: string;
      let cwd: string;
      if (!TEST_MODE && wanted === '.') {
        const base = path.basename(root);
        resolvedProject = projects.some(
          (p) => p.toLowerCase() === base.toLowerCase(),
        )
          ? `${base} (whole workspace)`
          : base;
        cwd = folder;
      } else {
        const match = projects.find((p) => p.toLowerCase() === wanted);
        if (!match) {
          addTranscript(
            'system',
            `No project named "${project}".`,
            undefined,
            'error',
          );
          return;
        }
        const candidate = realpathSync(path.join(folder, match));
        if (path.dirname(candidate) !== folder) {
          addTranscript(
            'system',
            `"${project}" is outside ${root}.`,
            undefined,
            'error',
          );
          return;
        }
        resolvedProject = match;
        cwd = candidate;
      }
      manager.start(resolvedProject, cwd, trimmedTask, {
        newAgent: true,
        model: typeof model === 'string' && model ? model : undefined,
        effort: isEffort(effort) ? effort : undefined,
      });
    } catch (err) {
      addTranscript(
        'system',
        err instanceof Error ? err.message : String(err),
        undefined,
        'error',
      );
    }
  },
);

// Start again on a stopped card: the same agent id and first task, in its
// project folder as it resolves in the current workspace.
ipcMain.on('restart-agent', async (event, agentId: unknown) => {
  if (!fromApp(event) || typeof agentId !== 'string') return;
  await coreReady;
  try {
    await toolHandlers?.restartAgent(agentId);
  } catch (err) {
    addTranscript(
      'system',
      err instanceof Error ? err.message : String(err),
      undefined,
      'error',
    );
  }
});

// Stop/retire an individual running subagent by its id.
ipcMain.on('stop-agent', (event, agentId: unknown) => {
  if (!fromApp(event) || typeof agentId !== 'string') return;
  if (manager?.stopAgent(agentId) && target === agentId) {
    target = undefined;
    broadcast();
  }
});

ipcMain.on('send', async (event, text: unknown) => {
  if (!fromApp(event)) return;
  if (typeof text !== 'string' || !text.trim()) return;
  await coreReady;
  if (conversation) {
    try {
      conversation.typed(text.trim());
    } catch (err) {
      addTranscript(
        'system',
        err instanceof Error ? err.message : String(err),
        undefined,
        'error',
      );
    }
  } else {
    addTranscript('you', text.trim());
    addTranscript(
      'system',
      'The orchestrator is not available.',
      undefined,
      'error',
    );
  }
});

// The app's own page: the Vite dev server, or the packaged index.html.
const appPage: AppPage = {
  devServerUrl: MAIN_WINDOW_VITE_DEV_SERVER_URL || undefined,
  indexFile: path.join(
    __dirname,
    `../renderer/${MAIN_WINDOW_VITE_NAME}/index.html`,
  ),
};

// The only permission the app grants: the microphone, to its own page.
function allowMicrophoneOnly(): void {
  session.defaultSession.setPermissionRequestHandler(
    (_contents, permission, callback, details) => {
      const types = 'mediaTypes' in details ? (details.mediaTypes ?? []) : [];
      const audioOnly =
        permission === 'media' &&
        types.length > 0 &&
        types.every((type) => type === 'audio');
      callback(audioOnly && isAppUrl(appPage, details.requestingUrl));
    },
  );
  session.defaultSession.setPermissionCheckHandler(
    (_contents, permission, requestingOrigin) =>
      permission === 'media' && isAppOrigin(appPage, requestingOrigin),
  );
}

// The voice process, made once and then started and stopped.
function voiceProcess(): VoiceProcess {
  if (voice) return voice;
  const made = new VoiceProcess({
    voiceDir: path.join(app.getAppPath(), 'voice'),
    allowedOrigin: appOrigin(appPage),
    kokoroVoice: config.kokoroVoice,
  });
  made.on('state', () => {
    // Follow the voice process: connect the control channel once it is
    // ready (again, after a restart), drop it when it stops. The window
    // connects (and opens the microphone) only while it is ready, and
    // releases the microphone when it stops.
    const info = made.connectInfo();
    if (info) bridge.connect(info.url, info.secret);
    else bridge.disconnect();
    broadcast();
  });
  voice = made;
  return made;
}

// The voice switch. Off stops the voice process: the microphone is released,
// nothing is spoken, and its memory is freed. Typing still works. On starts
// it again (and retries after an error).
let askedForMic = false;
function setVoice(on: boolean): void {
  if (quitting) return;
  voiceOn = on;
  if (on) {
    // The macOS microphone prompt, the first time voice is turned on.
    if (!TEST_MODE && !askedForMic && process.platform === 'darwin') {
      askedForMic = true;
      void systemPreferences.askForMediaAccess('microphone');
    }
    voiceProcess().start();
  } else {
    void voice?.stop();
  }
  broadcast();
}

ipcMain.on('set-voice', (event, on: unknown) => {
  if (!fromApp(event) || typeof on !== 'boolean') return;
  setVoice(on);
});

const createWindow = () => {
  mainWindow = new BrowserWindow({
    width: 1200,
    height: 800,
    title: 'Voice Orchestrator',
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      // Tests sample audio levels on a 10 ms timer, even in the background.
      backgroundThrottling: !TEST_MODE,
    },
  });

  // The window only ever shows the app: no navigating away (for example by
  // dropping a file on it) and no new windows.
  mainWindow.webContents.on('will-navigate', (event) => event.preventDefault());
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));

  if (MAIN_WINDOW_VITE_DEV_SERVER_URL) {
    mainWindow.loadURL(MAIN_WINDOW_VITE_DEV_SERVER_URL);
  } else {
    mainWindow.loadFile(appPage.indexFile);
  }
  mainWindow.on('closed', () => {
    mainWindow = undefined;
  });
};

app.whenReady().then(() => {
  allowMicrophoneOnly();
  // Voice starts off; the user turns it on. Tests use a fake mic.
  if (TEST_MODE) setVoice(true);
  createWindow();

  // On OS X it's common to re-create a window in the app when the
  // dock icon is clicked and there are no other windows open.
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    }
  });
});

// Stop every Claude session on quit, so no agent keeps working on its own,
// and wait for the voice process to exit so no Python process is left behind.
// stop() also cancels a restart that was waiting to run.
app.on('before-quit', (event) => {
  bridge.disconnect();
  orchestrator?.close();
  manager?.closeAll();
  void mcpHttp?.close();
  mcpHttp = undefined;
  if (quitting) return;
  quitting = true;
  if (!voice) return;
  const wasRunning = voice.running;
  const stopped = voice.stop();
  if (wasRunning) {
    event.preventDefault();
    void stopped.finally(() => app.quit());
  }
});

// Quit when all windows are closed, except on macOS. There, it's common
// for applications and their menu bar to stay active until the user quits
// explicitly with Cmd + Q.
app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});
