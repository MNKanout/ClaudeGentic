import {
  app,
  BrowserWindow,
  ipcMain,
  session,
  systemPreferences,
} from 'electron';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import started from 'electron-squirrel-startup';
import type { AppState, TranscriptEntry } from './shared/types';
import { AgentManager, type QueryFn } from './main/agentManager';
import { Orchestrator } from './main/orchestrator';
import { loadSdk } from './main/sdk';
import { buildToolServer, createToolHandlers } from './main/tools';
import { VoiceProcess } from './main/voiceProcess';

// Handle creating/removing shortcuts on Windows when installing/uninstalling.
if (started) {
  app.quit();
}

// WebRTC media to the voice process stays on 127.0.0.1 (it offers only a
// loopback candidate), so let the window use loopback candidates too.
app.commandLine.appendSwitch('allow-loopback-in-peer-connection');

// Automated tests only: feed a WAV file in as the microphone, so no real mic
// (and no macOS permission prompt) is involved. Never set in normal use.
const TEST_AUDIO = process.env.VO_TEST_FAKE_AUDIO;
const TEST_MODE = Boolean(TEST_AUDIO);
if (TEST_AUDIO) {
  app.commandLine.appendSwitch('use-fake-device-for-media-stream');
  app.commandLine.appendSwitch('use-fake-ui-for-media-stream');
  app.commandLine.appendSwitch('use-file-for-fake-audio-capture', TEST_AUDIO);
  // The sandboxed audio service cannot read the WAV file otherwise.
  app.commandLine.appendSwitch('disable-features', 'AudioServiceSandbox');
  if (process.env.VO_TEST_MUTE_OUTPUT)
    app.commandLine.appendSwitch('mute-audio');
}

// Phase 4 moves these into a config file.
const PROJECTS_ROOT = path.join(os.homedir(), 'dev');
const ORCHESTRATOR_MODEL = 'haiku';
const MAX_TRANSCRIPT = 200;

let mainWindow: BrowserWindow | undefined;
let manager: AgentManager | undefined;
let orchestrator: Orchestrator | undefined;
let voice: VoiceProcess | undefined;
const transcript: TranscriptEntry[] = [];

function state(): AppState {
  return {
    agents: manager?.list() ?? [],
    transcript,
    orchestratorBusy: orchestrator?.isBusy() ?? false,
    voice: voice?.state ?? { status: 'stopped' },
  };
}

function broadcast(): void {
  mainWindow?.webContents.send('state', state());
}

function addTranscript(
  speaker: TranscriptEntry['speaker'],
  text: string,
): void {
  transcript.push({ time: Date.now(), speaker, text });
  if (transcript.length > MAX_TRANSCRIPT) transcript.shift();
  broadcast();
}

// Load the SDK and build the agent manager and orchestrator.
async function startCore(): Promise<void> {
  const sdk = await loadSdk();
  const queryFn = sdk.query as unknown as QueryFn;
  manager = new AgentManager(queryFn);
  manager.on('change', broadcast);
  const handlers = createToolHandlers(manager, PROJECTS_ROOT);
  orchestrator = new Orchestrator(
    queryFn,
    buildToolServer(sdk, handlers),
    ORCHESTRATOR_MODEL,
  );
  orchestrator.on('reply', (text: string) =>
    addTranscript('orchestrator', text),
  );
  orchestrator.on('failure', (text: string) => addTranscript('system', text));
  orchestrator.on('busy', broadcast);
}

const coreReady = startCore().catch((err: unknown) => {
  addTranscript(
    'system',
    `Could not start: ${err instanceof Error ? err.message : String(err)}`,
  );
});

ipcMain.handle('get-state', () => state());
ipcMain.handle('voice-connect-info', () => voice?.connectInfo());
ipcMain.on('test-mode', (event) => {
  event.returnValue = TEST_MODE;
});
ipcMain.on('send', async (_event, text: unknown) => {
  if (typeof text !== 'string' || !text.trim()) return;
  addTranscript('you', text.trim());
  await coreReady;
  orchestrator?.send(text.trim());
});

// The renderer's origin: the Vite dev server, or file:// (origin "null").
function appOrigin(): string {
  return MAIN_WINDOW_VITE_DEV_SERVER_URL
    ? new URL(MAIN_WINDOW_VITE_DEV_SERVER_URL).origin
    : 'null';
}

function indexFile(): string {
  return path.join(
    __dirname,
    `../renderer/${MAIN_WINDOW_VITE_NAME}/index.html`,
  );
}

// True for the app's own page (dev server or its index.html), nothing else.
function isAppUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    if (MAIN_WINDOW_VITE_DEV_SERVER_URL) return parsed.origin === appOrigin();
    parsed.hash = '';
    parsed.search = '';
    return parsed.href === pathToFileURL(indexFile()).href;
  } catch {
    return false;
  }
}

function isAppOrigin(origin: string): boolean {
  return MAIN_WINDOW_VITE_DEV_SERVER_URL
    ? origin === appOrigin()
    : origin.startsWith('file://');
}

// The only permission the app grants: the microphone, to its own page.
function allowMicrophoneOnly(): void {
  session.defaultSession.setPermissionRequestHandler(
    (_contents, permission, callback, details) => {
      const types = 'mediaTypes' in details ? (details.mediaTypes ?? []) : [];
      const audioOnly =
        permission === 'media' &&
        types.length > 0 &&
        types.every((type) => type === 'audio');
      callback(audioOnly && isAppUrl(details.requestingUrl));
    },
  );
  session.defaultSession.setPermissionCheckHandler(
    (_contents, permission, requestingOrigin) =>
      permission === 'media' && isAppOrigin(requestingOrigin),
  );
}

function startVoice(): void {
  voice = new VoiceProcess({
    voiceDir: path.join(app.getAppPath(), 'voice'),
    allowedOrigin: appOrigin(),
  });
  voice.on('state', broadcast);
  voice.start();
}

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
    mainWindow.loadFile(indexFile());
  }
  mainWindow.on('closed', () => {
    mainWindow = undefined;
  });
};

app.whenReady().then(() => {
  allowMicrophoneOnly();
  // Shows the macOS microphone prompt on first use. Tests use a fake mic.
  if (!TEST_MODE && process.platform === 'darwin') {
    void systemPreferences.askForMediaAccess('microphone');
  }
  startVoice();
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
let voiceStopped = false;
app.on('before-quit', (event) => {
  orchestrator?.close();
  manager?.closeAll();
  if (voice?.running && !voiceStopped) {
    event.preventDefault();
    voiceStopped = true;
    void voice.stop().finally(() => app.quit());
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
