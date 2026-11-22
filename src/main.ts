import {
  app,
  BrowserWindow,
  dialog,
  type IpcMainEvent,
  ipcMain,
  session,
  systemPreferences,
} from 'electron';
import { realpathSync } from 'node:fs';
import path from 'node:path';
import started from 'electron-squirrel-startup';
import {
  type AppState,
  MODES,
  type Mode,
  type TranscriptEntry,
} from './shared/types';
import { AgentManager, type Outcome, type QueryFn } from './main/agentManager';
import { Commands } from './main/commands';
import {
  type Config,
  SettingsUpdateSchema,
  configPath,
  expandHome,
  loadConfig,
  saveConfig,
} from './main/config';
import { Orchestrator } from './main/orchestrator';
import { LINES, checkWorkspace } from './main/permissions';
import { loadSdk } from './main/sdk';
import { type AppPage, appOrigin, isAppOrigin, isAppUrl } from './main/appUrl';
import { buildToolServer, createToolHandlers } from './main/tools';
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
const loaded = loadConfig(CONFIG_FILE);
let config: Config = loaded.config;
let configError = loaded.error;
// The folder agents work in, and the only one they can reach.
const workspace = () => expandHome(config.workspace);
const MAX_TRANSCRIPT = 200;

let mainWindow: BrowserWindow | undefined;
let manager: AgentManager | undefined;
let orchestrator: Orchestrator | undefined;
let voice: VoiceProcess | undefined;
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

function state(): AppState {
  return {
    agents: manager?.list() ?? [],
    transcript,
    orchestratorBusy: orchestrator?.isBusy() ?? false,
    voice: voice?.state ?? { status: 'stopped' },
    voiceOn,
    globalMode: manager?.getGlobalMode() ?? config.defaultPermissionMode,
    settings: { maxAgents: config.maxAgents, workspace: workspace() },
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

// Load the SDK and build the agent manager and orchestrator.
async function startCore(): Promise<void> {
  const sdk = await loadSdk();
  const queryFn = sdk.query as unknown as QueryFn;
  manager = new AgentManager(queryFn, {
    globalMode: config.defaultPermissionMode,
    projectModes: Object.fromEntries(
      Object.entries(config.projects).map(([name, p]) => [
        name,
        p.permissionMode,
      ]),
    ),
    // Agents may not touch the config file (it could give them Bypass).
    protectedDir: path.dirname(CONFIG_FILE),
    maxAgents: () => config.maxAgents,
  });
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
  );
  manager.on('approval', (project, approval) =>
    commands?.announce(project, approval),
  );
  // The voice process speaks prompts only once the user is quiet, and says
  // when: only then can a prompt be answered by voice.
  bridge.on('spoken', (id: string, epoch: number) =>
    commands?.spoken(id, epoch),
  );
  // A short announcement when an agent finishes, never its own words.
  manager.on('finished', (project: string, outcome: Outcome) =>
    outcome === 'done'
      ? commands?.notify(LINES.finished(project))
      : commands?.notify(LINES.failed(project), 'error'),
  );
  // If the voice process went away, a prompt may not have been heard: a
  // bare yes must not answer it (named answers and clicks still work).
  bridge.on('disconnected', () => commands?.voiceLost());
  bridge.on('session-lost', () => commands?.voiceLost());
  // Voice is back: ask again about requests that were never heard.
  bridge.on('session-up', () => commands?.voiceBack());
  // Automated tests may only touch the throwaway ~/dev/vo-sandbox.
  const handlers = createToolHandlers(
    manager,
    workspace,
    TEST_MODE ? ['vo-sandbox'] : undefined,
  );
  orchestrator = new Orchestrator(
    queryFn,
    buildToolServer(sdk, handlers),
    config.orchestratorModel,
  );
  orchestrator.on('reply', (text: string) =>
    addTranscript('orchestrator', text),
  );
  orchestrator.on('failure', (text: string) =>
    addTranscript('system', text, undefined, 'error'),
  );
  orchestrator.on('busy', broadcast);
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

const coreReady = startCore().catch((err: unknown) => {
  addTranscript(
    'system',
    `Could not start: ${err instanceof Error ? err.message : String(err)}`,
    undefined,
    'error',
  );
});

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
  updateConfig(parsed.data);
});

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
  if (updateConfig({ workspace: real }))
    manager?.stopAll('Stopped: the workspace folder changed.');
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
ipcMain.on('set-target', (event, project: unknown) => {
  if (!fromApp(event)) return;
  if (project === null) target = undefined;
  else if (typeof project === 'string' && manager?.get(project))
    target = project;
  else return;
  broadcast();
});

ipcMain.on('send', async (event, text: unknown) => {
  if (!fromApp(event)) return;
  if (typeof text !== 'string' || !text.trim()) return;
  await coreReady;
  if (conversation) {
    conversation.typed(text.trim());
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
