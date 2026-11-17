import { app, BrowserWindow, ipcMain } from 'electron';
import os from 'node:os';
import path from 'node:path';
import started from 'electron-squirrel-startup';
import type { AppState, TranscriptEntry } from './shared/types';
import { AgentManager, type QueryFn } from './main/agentManager';
import { Orchestrator } from './main/orchestrator';
import { loadSdk } from './main/sdk';
import { buildToolServer, createToolHandlers } from './main/tools';

// Handle creating/removing shortcuts on Windows when installing/uninstalling.
if (started) {
  app.quit();
}

// Phase 4 moves these into a config file.
const PROJECTS_ROOT = path.join(os.homedir(), 'dev');
const ORCHESTRATOR_MODEL = 'haiku';
const MAX_TRANSCRIPT = 200;

let mainWindow: BrowserWindow | undefined;
let manager: AgentManager | undefined;
let orchestrator: Orchestrator | undefined;
const transcript: TranscriptEntry[] = [];

function state(): AppState {
  return {
    agents: manager?.list() ?? [],
    transcript,
    orchestratorBusy: orchestrator?.isBusy() ?? false,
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
ipcMain.on('send', async (_event, text: unknown) => {
  if (typeof text !== 'string' || !text.trim()) return;
  addTranscript('you', text.trim());
  await coreReady;
  orchestrator?.send(text.trim());
});

const createWindow = () => {
  mainWindow = new BrowserWindow({
    width: 1200,
    height: 800,
    title: 'Voice Orchestrator',
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
    },
  });

  if (MAIN_WINDOW_VITE_DEV_SERVER_URL) {
    mainWindow.loadURL(MAIN_WINDOW_VITE_DEV_SERVER_URL);
  } else {
    mainWindow.loadFile(
      path.join(__dirname, `../renderer/${MAIN_WINDOW_VITE_NAME}/index.html`),
    );
  }
  mainWindow.on('closed', () => {
    mainWindow = undefined;
  });
};

app.whenReady().then(() => {
  createWindow();

  // On OS X it's common to re-create a window in the app when the
  // dock icon is clicked and there are no other windows open.
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    }
  });
});

// Stop every Claude session on quit, so no agent keeps working on its own.
app.on('before-quit', () => {
  orchestrator?.close();
  manager?.closeAll();
});

// Quit when all windows are closed, except on macOS. There, it's common
// for applications and their menu bar to stay active until the user quits
// explicitly with Cmd + Q.
app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});
