import {
  app,
  BrowserWindow,
  dialog,
  type IpcMainEvent,
  ipcMain,
  nativeTheme,
  safeStorage,
  session,
  shell,
  systemPreferences,
} from 'electron';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  type AppState,
  type AuthState,
  type ChatTarget,
  EFFORT_LEVELS,
  type EffortLevel,
  MODES,
  type Mode,
  type ModelOption,
  type ProjectInfo,
  type SlashCommandView,
  type TranscriptEntry,
  type UiScale,
} from './shared/types';
import {
  fallbackModels,
  findModelOption,
  supportedEffortsFor,
} from './shared/models';
import {
  AgentManager,
  type Outcome,
  type QueryFn,
  type ThreadStore,
} from './main/agentManager';
import { moveToNewName } from './main/appRename';
import {
  checkClaudeAuth,
  findBinary,
  signInClaude,
  signOutClaude,
} from './main/auth';
import { Commands } from './main/commands';
import {
  type Config,
  LocalModelId,
  ModelName,
  SettingsUpdateSchema,
  applyModelUpdate,
  claudeDataDir,
  linkUserClaudeMd,
  configPath,
  loadConfig,
  localBackend,
  modelConfig,
  oldConfigDir,
  saveConfig,
} from './main/config';
import { Orchestrator } from './main/orchestrator';
import { PlanLimits } from './main/usage';
import { ChatHistory } from './main/chatHistory';
import {
  type ChatPlugin,
  chatFor,
  chatSlugOf,
  setChatsRootForTests,
} from './main/chats';
import {
  consentDetail,
  findPlugin,
  installedPlugins,
  pluginAccess,
  pluginFingerprint,
  pluginRun,
  remoteServers,
  signInKey,
} from './main/pluginAccess';
import {
  checkRemote,
  proxyServer,
  type RemoteServer,
} from './main/pluginProxy';
import { SignInStore, StoredLogin, signIn } from './main/pluginSignIn';
import { readPluginInventory } from './main/plugins';
import { changedFiles, listFiles, readProjectFile } from './main/projectFiles';
import {
  checkProjectFolder,
  codeViewRoot,
  commandToTarget,
  projectFolder,
  projectList,
  sendToTarget,
  targetAgent,
  userClaudeMd,
} from './main/projects';
import { LINES, protectedFolders } from './main/permissions';
import { Reports } from './main/reports';
import { commandRequest } from './main/slashCommands';
import { finishSpeech, summaryLine } from './main/spokenAnswer';
import { SpokenDetails } from './main/spokenDetails';
import { Summarizer } from './main/summarizer';
import {
  LOCAL_MIN_CONTEXT,
  type LocalModel,
  fetchLocalModels,
  loadSdk,
  withClaudeCodePath,
} from './main/sdk';
import { type AppPage, appOrigin, isAppOrigin, isAppUrl } from './main/appUrl';
import { buildToolServer, contextLine, createToolHandlers } from './main/tools';
import { Conversation } from './main/conversation';
import { BrowserPanel } from './main/browserView';
import { createBrowserTools } from './main/browserTools';
import { parseAddress, parseRect } from './main/browserInput';
import { VoiceBridge } from './main/voiceBridge';
import { addLoginPath } from './main/loginPath';
import { voiceLocations } from './main/packagedPaths';
import { VoiceProcess, findUv } from './main/voiceProcess';
import { VoiceSetup, afterEngineSwitch } from './main/voiceSetup';
import { hubCacheDir } from './main/voiceModels';
import { watchWindowDraws } from './main/windowWatch';
import {
  blendsTitleBar,
  windowButtonsAt,
  windowChrome,
} from './main/windowChrome';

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

// Automated tests get a fresh folder of their own for everything the app
// keeps: Electron's data (it must be set before the app is ready), and the
// config and chats unless the test gives its own. They never write into the
// user's real folders: a config made at ~/.claudegentic by a test run would
// also stop the real one from ever moving there (appRename.ts never merges).
const TEST_DIR = TEST_MODE
  ? realpathSync(mkdtempSync(path.join(os.tmpdir(), 'claudegentic-test-')))
  : undefined;
if (TEST_DIR) {
  const userData = path.join(TEST_DIR, 'user-data');
  mkdirSync(userData);
  app.setPath('userData', userData);
  setChatsRootForTests(
    process.env.VO_TEST_CHATS || path.join(TEST_DIR, 'chats'),
  );
}
// The app was renamed: move its folders from the old name, once, before
// anything below reads them (appRename.ts). Never in automated tests. A
// problem never stops the app: it starts with the new folders.
try {
  moveToNewName({
    home: os.homedir(),
    appData: app.getPath('appData'),
    userData: app.getPath('userData'),
    testMode: TEST_MODE,
  });
} catch (err) {
  console.warn(`Could not move the app's folders to its new name: ${err}`);
}

// Read at startup. The Settings panel saves its changes back; most other
// fields take effect when the app restarts. Automated tests may point at
// their own config file.
const CONFIG_FILE = TEST_DIR
  ? process.env.VO_TEST_CONFIG ||
    path.join(TEST_DIR, '.claudegentic', 'config.json')
  : configPath();
const APP_DIR = path.dirname(CONFIG_FILE);
const CLAUDE_DIR = claudeDataDir(APP_DIR);
// The Claude folder agents and the orchestrator run with. Automated tests
// have no login in their own folder, so they use the user's normal Claude
// login instead (as before the app had its own).
const RUN_CLAUDE_DIR = TEST_MODE ? undefined : CLAUDE_DIR;
// Sign-ins to plugins' online servers, encrypted with the Mac's keychain,
// in the app's own folder (agents can't read it).
const signIns = new SignInStore(path.join(APP_DIR, 'sign-ins.json'), {
  available: () => safeStorage.isEncryptionAvailable(),
  encrypt: (text) => safeStorage.encryptString(text),
  decrypt: (data) => safeStorage.decryptString(data),
});
// An agent's (or a check's) use of a saved sign-in: never a new one.
const savedLogin = (remote: RemoteServer) =>
  new StoredLogin(signIns, remote.signInKey, remote.url, remote.label);
const loaded = loadConfig(CONFIG_FILE);
let config: Config = loaded.config;
let configError = loaded.error;
// The projects the user added, and the chats (folders the app made);
// agents only ever work inside one of them.
const projects = () => projectList(config.projects);
// Each chat's history, kept with the chats (chatHistory.ts). An automated
// test without a chats folder of its own keeps none.
const chatHistory =
  !TEST_MODE || process.env.VO_TEST_CHATS ? new ChatHistory() : undefined;
// Where a chat's lead keeps its thread, by the name of the chat's folder.
// Projects keep none.
function chatThread(project: string): ThreadStore | undefined {
  const chat = projects().find((p) => p.name === project && p.chat);
  const slug = chat && chatSlugOf(chat.path);
  if (!chatHistory || !chat || !slug) return undefined;
  return {
    // The folder's name stays when the chat's shown name changes.
    key: slug,
    load: () => chatHistory.load(slug),
    save: (thread) => chatHistory.save(slug, thread),
    // The same chat's folder, checked again like at any agent's start.
    folder: () => {
      const now = projects().find((p) => p.chat && p.path === chat.path);
      if (!now) throw new Error(`${project} is no longer a chat.`);
      return projectFolder(now);
    },
  };
}

// The chat for a plugin agents may use (named by its id or name), made the
// first time; or a new chat without a plugin. From New chat in the sidebar
// or the orchestrator's start_chat. Never turns a plugin on.
function openChat(plugin?: string): ProjectInfo {
  let chosen: ChatPlugin | undefined;
  if (plugin) {
    const wanted = plugin.trim().toLowerCase();
    const found = installedPlugins().find((p) =>
      [p.id, p.name, p.displayName].some((n) => n.toLowerCase() === wanted),
    );
    if (!found) throw new Error(`No plugin named ${plugin}.`);
    if (pluginAccess(config.allowedPlugins)[found.id] !== 'allowed')
      throw new Error(
        `${found.displayName} isn't on for agents. The user can turn it on in the Plugins view.`,
      );
    chosen = { id: found.id, name: found.name, displayName: found.displayName };
  }
  const { path: dir, added } = chatFor(config.projects, chosen);
  // A new chat starts with no history, even in a folder used before.
  const slug = added && chatSlugOf(added.path);
  if (slug) chatHistory?.remove(slug);
  if (added && !updateConfig({ projects: [...config.projects, added] }))
    throw new Error("The chat couldn't be saved.");
  const chat = projects().find((p) => p.path === dir);
  if (!chat) throw new Error("The chat couldn't be made.");
  return chat;
}
const MAX_TRANSCRIPT = 200;

let mainWindow: BrowserWindow | undefined;
// The built-in browser's panel in that window.
let browserPanel: BrowserPanel | undefined;
let manager: AgentManager | undefined;
let orchestrator: Orchestrator | undefined;
// The plan's 5-hour and weekly usage, for the meters under Settings.
const planLimits = new PlanLimits();
planLimits.on('change', () => broadcast());
// Leads' reports on their way up to the orchestrator.
let reports: Reports | undefined;
let voice: VoiceProcess | undefined;
// Where the voice code and its Python environment are (they differ when
// packaged), and the check and download that put the voice models there.
const voicePlaces = voiceLocations({
  packaged: app.isPackaged,
  appPath: app.getAppPath(),
  resourcesPath: process.resourcesPath,
  userData: app.getPath('userData'),
});
// Added to the Python children's environment: the packaged paths, and the one
// model cache folder Node looks in, so Python can't pick another.
const voiceEnvExtra = {
  ...voicePlaces.voiceEnv,
  HF_HUB_CACHE: hubCacheDir(),
};
const voiceSetup = new VoiceSetup({
  voiceDir: voicePlaces.voiceDir,
  envDir:
    voicePlaces.voiceEnv.UV_PROJECT_ENVIRONMENT ??
    path.join(voicePlaces.voiceDir, '.venv'),
  stateDir: app.getPath('userData'),
  speechToText: () => config.speechToText,
  extraEnv: voiceEnvExtra,
  bundledUv: voicePlaces.bundledUv,
  // The voice process starts without the dev packages too (see voiceProcess()).
  noDev: app.isPackaged,
  locateUv: () => findUv(existsSync, process.env.PATH, voicePlaces.bundledUv),
});
voiceSetup.on('state', () => broadcast());
// Files only: nothing is downloaded until the user says so.
voiceSetup.check();
// Whether the first-run question about the voice models may be shown: until
// the user says "Not now" (saved in the config), and again when they turn
// voice on while the models are missing.
let voiceSetupAsk = !config.voiceSetupDeclined;
let auth: AuthState = { status: 'checking' };
let coreBridgeCleanup: (() => void) | undefined;
// Whether the user turned voice on. It starts off: the microphone is not
// opened and the voice process (about 2 GB of speech models) is not running
// until they do. Automated tests start with it on, for their fake mic.
let voiceOn = false;
// Dictation (the mic in the chat box): the voice process listens and what the
// user says lands in the chat box; nothing is spoken. Never at the same time
// as voice mode (voiceOn).
let dictating = false;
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
// The project or agent the user picked: what they say or type goes to it
// instead of the orchestrator (Home), until they go back to Home.
let target: ChatTarget | undefined;
// Why the user's last message to a project or agent wasn't delivered, shown
// in that conversation while it's the one picked.
let targetNotice: { name: string; text: string } | undefined;
const targetName = () =>
  target && ('agent' in target ? target.agent : target.project);
// The orchestrator's tools, also used for Start again on a stopped card.
let toolHandlers: ReturnType<typeof createToolHandlers> | undefined;
let availableModels: ModelOption[] = [];
function buildContextSnapshot(): string {
  const names = projects()
    .filter((p) => !p.missing && !p.chat)
    .map((p) => p.name);
  const chats = projects()
    .filter((p) => !p.missing && p.chat)
    .map((p) => p.name);
  const access = pluginAccess(config.allowedPlugins);
  const plugins = installedPlugins()
    .filter((p) => access[p.id] === 'allowed')
    .map((p) => p.displayName);
  const agents = manager?.list() ?? [];
  const agentSummary =
    agents.length === 0 ? 'none' : agents.map(contextLine).join('; ');
  return `[Context: projects: ${names.join(', ') || 'none (the user adds them in the sidebar)'}; chats: ${chats.join(', ') || 'none'}; plugins agents can use: ${plugins.join(', ') || 'none (the user turns them on in Plugins)'}; active subagents: ${agentSummary}]`;
}

// The slash commands the chat box offers: the running agent's it talks to
// (the same one a command would go to), or Home's. Only ones main allows.
function commandMenu(): SlashCommandView[] | undefined {
  if (!target) return orchestrator?.commands();
  const agent = manager && targetAgent(manager, target);
  return agent ? manager?.commandsFor(agent.id) : undefined;
}

// The models to pick from, in the menus and in the orchestrator's tools:
// in Local mode the local model only.
function modelChoices(): ModelOption[] {
  const local = localBackend(config);
  if (local)
    return [{ id: local.model, name: `Local · ${local.model}`, efforts: [] }];
  return availableModels.length > 0 ? availableModels : fallbackModels();
}

function state(): AppState {
  const modelCfg = modelConfig(config);
  const commandList = commandMenu();
  const local = localBackend(config);
  const models = modelChoices();
  const browser = browserPanel?.snapshot();
  const settingsModels = local
    ? { orchestratorModel: local.model, agentModel: local.model }
    : {
        orchestratorModel: modelCfg.orchestratorModel,
        ...(modelCfg.orchestratorEffort
          ? { orchestratorEffort: modelCfg.orchestratorEffort }
          : {}),
        ...(modelCfg.agentModel ? { agentModel: modelCfg.agentModel } : {}),
        ...(modelCfg.agentEffort ? { agentEffort: modelCfg.agentEffort } : {}),
      };
  return {
    auth,
    projects: projects(),
    agents: manager?.list() ?? [],
    transcript,
    orchestratorBusy: orchestrator?.isBusy() ?? false,
    ...(orchestrator?.currentTurn()
      ? { orchestratorTurn: orchestrator.currentTurn() }
      : {}),
    voice: voice?.state ?? { status: 'stopped' },
    voiceSetup: voiceSetup.state,
    voiceSetupDeclined: !voiceSetupAsk,
    voiceOn,
    dictating,
    globalMode: manager?.getGlobalMode() ?? config.defaultPermissionMode,
    availableModels: models,
    orchestratorModel: orchestrator
      ? orchestrator.getModel()
      : settingsModels.orchestratorModel,
    orchestratorEffort: orchestrator
      ? orchestrator.getEffort()
      : settingsModels.orchestratorEffort,
    settings: {
      maxAgents: config.maxAgents,
      theme: config.theme,
      uiScale: config.uiScale as UiScale,
      speechToText: config.speechToText,
      localExtras: config.localExtras,
      ...settingsModels,
    },
    backend: config.backend,
    ...(config.localModel ? { localModel: config.localModel } : {}),
    ...(target ? { target } : {}),
    ...(targetNotice && targetNotice.name === targetName()
      ? { targetNotice: targetNotice.text }
      : {}),
    ...(commandList ? { commands: commandList } : {}),
    ...(orchestrator?.contextPercent() !== undefined
      ? { homeContext: orchestrator.contextPercent() }
      : {}),
    planUsage: planLimits.current(),
    ...(configError ? { configError } : {}),
    ...(browser ? { browser } : {}),
    ...(blendsTitleBar(process.platform)
      ? { blendedBar: true, fullScreen: mainWindow?.isFullScreen() ?? false }
      : {}),
  };
}

// The look from Settings. The theme goes through Electron's native theme,
// so the window's prefers-color-scheme (the CSS, the scrollbars, the code
// editor) follows it; System follows the Mac.
function applyLook(): void {
  nativeTheme.themeSource = config.theme;
  mainWindow?.webContents.setZoomFactor(config.uiScale);
  // The browser's native view is placed in the window's points, which the
  // zoom changes.
  browserPanel?.layout();
  // The zoom changes the top bar's height but not the window buttons', so
  // they are centred in it again.
  if (blendsTitleBar(process.platform))
    mainWindow?.setWindowButtonPosition(windowButtonsAt(config.uiScale));
}

function broadcast(): void {
  mainWindow?.webContents.send('state', state());
}

// The orchestrator's session starts again (its tools changed), now or when
// the turn in progress ends.
let orchestratorRestart = false;
function restartOrchestrator(): void {
  if (orchestrator?.isBusy()) {
    // A restart left over after the backend switched is harmless: it only
    // starts the new session again.
    orchestratorRestart = true;
    return;
  }
  orchestratorRestart = false;
  orchestrator?.close();
}

// A browser tool opened or moved the page: show the user the Browser tab.
function revealBrowser(): void {
  mainWindow?.webContents.send('browser-reveal');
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
  reports?.dispose();
  reports = undefined;
  orchestrator?.close();
  orchestrator = undefined;
  manager?.stopAll(reason);
  manager?.closeAll();
  manager = undefined;
  // Every chat's thread written now: the next core reads it back.
  chatHistory?.flush();
  coreBridgeCleanup?.();
  coreBridgeCleanup = undefined;
}

// Whether LM Studio has the local model loaded, with enough context: the
// model with its loaded context, and a line in the transcript if it isn't
// ready (everything still starts: LM Studio may be started after).
async function checkLocalModel(local: LocalModel): Promise<LocalModel> {
  let found;
  try {
    found = (await fetchLocalModels(local.url)).find(
      (m) => m.id === local.model,
    );
  } catch (err) {
    addTranscript(
      'system',
      `LM Studio isn't answering at ${local.url} (${err instanceof Error ? err.message : String(err)}). Start its server, with ${local.model} loaded at a context of ${LOCAL_MIN_CONTEXT} or more.`,
      undefined,
      'error',
    );
    return local;
  }
  const problem = !found
    ? `LM Studio doesn't list ${local.model}.`
    : found.loaded === false
      ? `${local.model} isn't loaded in LM Studio. Loaded on its own at first use it gets LM Studio's default context, which is too small: load it first, at a context of ${LOCAL_MIN_CONTEXT} or more.`
      : found.context !== undefined && found.context < LOCAL_MIN_CONTEXT
        ? `${local.model} is loaded with a context of ${found.context}, too small for Claude Code: load it again at ${LOCAL_MIN_CONTEXT} or more.`
        : undefined;
  if (problem) addTranscript('system', problem, undefined, 'error');
  return found?.context ? { ...local, context: found.context } : local;
}

// Build the agent manager and orchestrator once the user is signed in.
async function startCore(): Promise<void> {
  await stopCore('Stopped: restarting.');
  // Local mode: everything on one local model, or nothing until one is
  // picked.
  let local: LocalModel | undefined;
  if (config.backend === 'local') {
    local = localBackend(config);
    if (!local) {
      addTranscript(
        'system',
        'Local mode needs a model: pick one at the top.',
        undefined,
        'error',
      );
      return;
    }
    local = await checkLocalModel(local);
  }
  const projectModes = Object.fromEntries(
    projects().flatMap((p, i) => {
      const mode = config.projects[i]?.permissionMode;
      return mode ? [[p.name, mode]] : [];
    }),
  );

  const modelCfg = modelConfig(config);
  const agentModel = () => modelConfig(config).agentModel;
  const agentEffort = () => modelConfig(config).agentEffort;
  const supportedEfforts = (model?: string) => {
    const models =
      availableModels.length > 0 ? availableModels : fallbackModels();
    if (!model) return supportedEffortsFor(models, undefined);
    return findModelOption(models, model)
      ? supportedEffortsFor(models, model)
      : undefined;
  };
  // Whether Claude Code lists a model as able to run Auto.
  const runsAuto = (model?: string) =>
    findModelOption(availableModels, model)?.supportsAutoMode;

  // App agents follow the user's global CLAUDE.md, as Claude Code does.
  try {
    if (RUN_CLAUDE_DIR) linkUserClaudeMd(RUN_CLAUDE_DIR);
  } catch {
    // Not fatal: agents still run, just without those instructions.
  }
  const sdk = await loadSdk();
  // Packaged, sessions run the user's installed Claude Code (see sdk.ts).
  const base = sdk.query as unknown as QueryFn;
  const queryFn = app.isPackaged
    ? withClaudeCodePath(base, () => {
        const claude = findBinary('claude');
        // Never fall back to the SDK's own binary: it is not shipped.
        if (!claude)
          throw new Error(
            'Claude Code was not found. Install Claude Code, then restart ClaudeGentic.',
          );
        return claude;
      })
    : base;
  manager = new AgentManager(queryFn, {
    limits: planLimits,
    globalMode: config.defaultPermissionMode,
    projectModes,
    // Agents may not touch the app folder (config and the Claude login), nor
    // its folder from before the rename while that is still there: one that
    // couldn't be moved may still hold the old config, login and sign-ins.
    // Nor Electron's data folder: the built-in browser's logins (cookies)
    // are in it.
    protectedDir: protectedFolders(
      APP_DIR,
      app.getPath('userData'),
      existsSync(oldConfigDir()) ? oldConfigDir() : undefined,
    ),
    claudeConfigDir: RUN_CLAUDE_DIR,
    maxAgents: () => config.maxAgents,
    agentModel,
    agentEffort,
    supportedEfforts,
    runsAuto,
    // Only plugins the user allowed by a click, checked at every start.
    // Their online servers are reached through the app, with its sign-in.
    plugins: () => {
      const run = pluginRun(config.allowedPlugins, RUN_CLAUDE_DIR);
      for (const remote of run.remote)
        run.mcpServers[remote.key] = proxyServer(remote, savedLogin(remote));
      return run;
    },
    // Chats keep their thread and their Claude conversation.
    history: chatThread,
    // Local mode: every agent on the local model (LM Studio, this Mac only).
    localModel: () => local,
    // What local agents get on top of their lean start, read at every start.
    localExtras: () => config.localExtras,
    // The browser tools a local agent gets with the Browser extra.
    browser: () =>
      createBrowserTools(sdk, {
        getPanel: () => browserPanel,
        reveal: revealBrowser,
        acting: true,
      }),
  });
  // Each chat shows its thread as it was, its lead stopped until the user
  // writes to it again.
  for (const chat of projects())
    if (chat.chat && !chat.missing) manager.restore(chat.name);
  const handlers = (toolHandlers = createToolHandlers(
    manager,
    projects,
    TEST_MODE ? ['vo-sandbox'] : undefined,
    modelChoices,
    openChat,
    // While it answers a lead's report, it may tell the user, never act.
    () => orchestrator?.currentTurn() !== 'report',
  ));
  orchestrator = new Orchestrator(
    queryFn,
    buildToolServer(sdk, handlers),
    modelCfg.orchestratorModel,
    undefined,
    RUN_CLAUDE_DIR,
    modelCfg.orchestratorEffort,
    buildContextSnapshot,
    // At Home the orchestrator follows the user's global CLAUDE.md, like
    // Claude Code; tests keep it out.
    TEST_MODE ? undefined : userClaudeMd,
    local,
    // Local mode with the Browser extra: it may read pages, not click.
    () =>
      config.localExtras.browser
        ? createBrowserTools(sdk, {
            getPanel: () => browserPanel,
            reveal: revealBrowser,
            acting: false,
          })
        : undefined,
  );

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
      // A new request: the window plays its chime, with voice on or off.
      chime: () => mainWindow?.webContents.send('request-chime'),
    },
    (text, tone) => addTranscript('system', text, undefined, tone),
    undefined,
    {
      listProjects: () =>
        projects()
          .filter((p) => !p.missing)
          .map((p) => p.name),
      hasTarget: () => Boolean(target),
    },
  );
  manager.on('approval', (project, approval) =>
    commands?.announce(project, approval),
  );
  // A request stopped waiting (answered by click or voice, refused, its
  // agent stopped, or a mode change): a prompt for it the voice process
  // still holds must not be said late, and Commands forgets it.
  manager.on('settled', (_agent: string, id: string) => {
    bridge.unsay([id]);
    commands?.forget(id);
  });
  // A looser mode retried an agent's waiting requests: say so in the
  // transcript, where they were shown (the card logs it too).
  manager.on('retry', (id: string, mode: Mode) =>
    addTranscript('system', LINES.retried(id, mode)),
  );
  // The voice process speaks prompts only once the user is quiet, and says
  // when: only then can a prompt be answered by voice.
  const onSpoken = (id: string, epoch: number) => commands?.spoken(id, epoch);
  // If the voice process went away, a prompt may not have been heard: a
  // bare yes must not answer it (named answers and clicks still work).
  const onVoiceLost = () => commands?.voiceLost();
  // Voice is back: one chime if requests the user never heard still wait.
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

  const summarizer = new Summarizer(
    queryFn,
    RUN_CLAUDE_DIR,
    undefined,
    undefined,
    local,
  );
  const spokenDetails = new SpokenDetails();

  // When an agent finishes: the one you're talking to (it, or its project,
  // is picked) answers you itself, read out; any other gets a short
  // announcement. Both go through the echo checks in commands.
  const leadReports = (reports = new Reports((text) =>
    orchestrator?.report(text),
  ));
  manager.on(
    'finished',
    (id: string, outcome: Outcome, answer: string | undefined) => {
      const view = manager?.get(id);
      const project = view?.project;
      const focused =
        !!target &&
        ('agent' in target ? target.agent === id : target.project === project);
      // A lead whose helpers still work in the background isn't done: it
      // gets another turn as they finish, and reports then.
      if (
        !focused &&
        outcome === 'done' &&
        view?.helpers?.some((h) => h.status === 'working')
      )
        return;
      // A lead the user isn't talking to reports up: the orchestrator tells
      // them what came in, at their next pause, and asks for decisions.
      if (!focused && outcome === 'done' && answer?.trim() && view) {
        addTranscript(
          'system',
          `${view.name} (${view.project}) reported back.`,
        );
        manager?.markReported(id);
        leadReports.add({
          name: view.name,
          project: view.project,
          chat: Boolean(projects().find((p) => p.name === view.project)?.chat),
          answer,
        });
        return;
      }
      const speech = finishSpeech(id, outcome, answer, focused);
      if (speech.kind === 'say') {
        commands?.notify(speech.text, speech.tone, { log: speech.log });
        return;
      }
      // A long answer: a spoken summary, then "Do you want more details?".
      // Without a summary (too slow, or no login), its first part instead.
      const who = targetName();
      void summarizer.summarize(speech.answer).then((summary) => {
        const next = summary ? 0 : 1;
        const { text, offer } = summaryLine(
          summary ?? speech.parts[0],
          next < speech.parts.length,
        );
        commands?.notify(text, undefined, { log: false });
        if (offer && who) spokenDetails.offer(who, speech.parts, next);
      });
    },
  );
  orchestrator.on('reply', (text: string) =>
    addTranscript('orchestrator', text),
  );
  orchestrator.on('failure', (text: string) =>
    addTranscript('system', text, undefined, 'error'),
  );
  orchestrator.on('busy', (busy: boolean) => {
    broadcast();
    if (!busy && orchestratorRestart) setTimeout(restartOrchestrator, 0);
  });
  // A command's result line at Home ("Compacted the conversation.").
  orchestrator.on('notice', (text: string) => addTranscript('system', text));
  orchestrator.on('commands', broadcast);
  orchestrator.on('models', (models: ModelOption[]) => {
    availableModels = models;
    broadcast();
  });
  orchestrator.on('model-change', broadcast);
  orchestrator.on('context', broadcast);
  orchestrator.useLimits(planLimits);
  if (!TEST_ECHO) {
    const agents = manager;
    conversation = new Conversation(
      orchestrator,
      bridge,
      addTranscript,
      commands,
      {
        current: targetName,
        send: (_name, text) => sendToTarget(agents, projects(), target, text),
        command: (name, args) => commandToTarget(agents, target, name, args),
        notice: (name, text) => {
          targetNotice = text === undefined ? undefined : { name, text };
          broadcast();
        },
      },
      {
        active: () => dictating,
        text: (text) => mainWindow?.webContents.send('dictation', text),
      },
      spokenDetails,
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
// so overlapping clicks or slow probes can never write stale state.
function enqueueAuthTransition(
  fn: (epoch: number) => Promise<void>,
): Promise<void> {
  const epoch = ++authEpoch;
  const next = coreReady.then(() => fn(epoch));
  coreReady = next.catch(() => {});
  return next;
}

// A packaged app is opened from Finder with a minimal PATH: read the login
// shell's once, before anything looks for `claude`, git or npm.
const loginPath = app.isPackaged ? addLoginPath() : Promise.resolve();

// A packaged app runs the user's Claude Code, which must be at least the
// version the bundled SDK was built for. Left out in dev (own binary).
const MIN_CLAUDE_VERSION = app.isPackaged ? sdkClaudeVersion() : undefined;
function sdkClaudeVersion(): string | undefined {
  try {
    const file = path.join(
      app.getAppPath(),
      'node_modules/@anthropic-ai/claude-agent-sdk/package.json',
    );
    const { claudeCodeVersion } = JSON.parse(readFileSync(file, 'utf8'));
    return typeof claudeCodeVersion === 'string'
      ? claudeCodeVersion
      : undefined;
  } catch {
    return undefined;
  }
}

function initAuthAndCore(): Promise<void> {
  return enqueueAuthTransition(async (epoch) => {
    try {
      if (TEST_MODE) {
        if (epoch !== authEpoch) return;
        auth = { status: 'signed-in', plan: 'Test Mode' };
        await startCore();
        return;
      }
      auth = { status: 'checking' };
      broadcast();
      await loginPath;
      const checked = await checkClaudeAuth({
        claudeConfigDir: CLAUDE_DIR,
        minClaudeVersion: MIN_CLAUDE_VERSION,
      });
      if (epoch !== authEpoch) return;
      auth = checked;
      if (checked.status === 'signed-in') {
        await startCore();
      } else {
        broadcast();
      }
    } catch (err) {
      if (epoch !== authEpoch) return;
      auth = {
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
// Test mode hides the voice setup screen, except for a test of the screen.
ipcMain.on('test-voice-setup', (event) => {
  event.returnValue = TEST_MODE && process.env.VO_TEST_VOICE_SETUP === '1';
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

ipcMain.handle('sign-in', async (event) => {
  if (!fromApp(event)) return;
  if (auth.status === 'signing-in') return;
  await enqueueAuthTransition(async (epoch) => {
    if (epoch !== authEpoch) return;
    await stopCore('Stopped: signing in.');
    if (epoch !== authEpoch) return;
    auth = { status: 'signing-in' };
    broadcast();
    try {
      const res = await signInClaude({
        claudeConfigDir: CLAUDE_DIR,
        minClaudeVersion: MIN_CLAUDE_VERSION,
      });
      if (epoch !== authEpoch) return;
      auth = res;
      if (res.status === 'signed-in') await startCore();
    } catch (err) {
      if (epoch !== authEpoch) return;
      auth = {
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
  // Immediately mark signed-out so any in-flight checking/signing-in probe
  // knows it has been superseded when authEpoch bumps.
  auth = { status: 'signed-out' };
  broadcast();
  await enqueueAuthTransition(async (epoch) => {
    if (epoch !== authEpoch) return;
    await stopCore('Stopped: signed out.');
    if (epoch !== authEpoch) return;
    try {
      await signOutClaude({ claudeConfigDir: CLAUDE_DIR });
    } catch {
      // Best-effort sign-out; the app shows signed out either way.
    }
    if (epoch !== authEpoch) return;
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
  // In Local mode the models are the local one: Claude's defaults stay as
  // they were, for when it's back on Claude.
  if (config.backend === 'local') {
    delete parsed.data.orchestratorModel;
    delete parsed.data.orchestratorEffort;
    delete parsed.data.agentModel;
    delete parsed.data.agentEffort;
  }
  const sttBefore = config.speechToText;
  const browserBefore = config.localExtras.browser;
  const patch = applyModelUpdate(parsed.data, config.localExtras);
  if (!updateConfig(patch)) return;
  if (config.speechToText !== sttBefore) {
    // The other engine's model may not be downloaded: ask, never fetch it
    // behind the user's back (the voice process would).
    const next = afterEngineSwitch(
      voiceSetup.check().status === 'ready',
      voiceOn || dictating,
    );
    if (next === 'ask') {
      setVoiceMode('off');
      voiceSetupAsk = true;
      broadcast();
    } else if (next === 'quiet') {
      // Not now, and not saved: turning voice on asks (setVoiceMode).
      voiceSetupAsk = false;
      broadcast();
    } else if (next === 'restart' && voice) {
      // A speech model is loaded once per voice process: restart it to switch.
      const running = voice;
      void running.stop().then(() => {
        if (!quitting && (voiceOn || dictating)) running.start();
      });
    }
  }
  // The main agent's tools are set when its session starts: it starts
  // again, at once if idle, otherwise when its turn ends.
  if (
    config.backend === 'local' &&
    config.localExtras.browser !== browserBefore &&
    orchestrator
  )
    restartOrchestrator();
  if (parsed.data.theme !== undefined || parsed.data.uiScale !== undefined)
    applyLook();
  if (
    parsed.data.orchestratorModel !== undefined ||
    parsed.data.orchestratorEffort !== undefined
  ) {
    const modelCfg = modelConfig(config);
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
    if (!fromApp(event) || config.backend === 'local') return;
    if (!isValidModelInput(model) || !isValidEffortInput(effort)) return;
    const resolvedModel =
      typeof model === 'string' && model
        ? model
        : modelConfig(config).orchestratorModel;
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

// The models the local server (LM Studio, on this Mac only) lists, for the
// Model menus. An error says LM Studio isn't there.
ipcMain.handle('list-local-models', async (event) => {
  if (!fromApp(event)) return { error: 'Not allowed.' };
  try {
    return { models: await fetchLocalModels(config.localModelUrl) };
  } catch (err) {
    return {
      error: `LM Studio isn't answering at ${config.localModelUrl} (${err instanceof Error ? err.message : String(err)}).`,
    };
  }
});

// The Claude | Local switch at the top: save it (Local with its model),
// then start everything again on it. The window asks the user first: every
// running agent stops. Returns why not, if it wasn't switched.
ipcMain.handle(
  'set-backend',
  async (event, backend: unknown, model: unknown) => {
    if (!fromApp(event)) return { error: 'Not allowed.' };
    if (backend !== 'claude' && backend !== 'local')
      return { error: 'Not allowed.' };
    if (backend === 'local' && !LocalModelId.safeParse(model).success)
      return { error: 'Pick a local model.' };
    const change: Partial<Config> =
      backend === 'local'
        ? { backend, localModel: model as string }
        : { backend };
    if (
      config.backend === backend &&
      (backend === 'claude' || config.localModel === model)
    )
      return {};
    if (!updateConfig(change))
      return { error: configError ?? "The setting couldn't be saved." };
    addTranscript(
      'system',
      backend === 'local'
        ? `Switched to Local · ${model as string}: everything starts again on it.`
        : 'Switched to Claude: everything starts again on it.',
    );
    await enqueueAuthTransition(async (epoch) => {
      if (epoch !== authEpoch || auth.status !== 'signed-in') return;
      try {
        await startCore();
      } catch (err) {
        addTranscript(
          'system',
          `Could not start: ${err instanceof Error ? err.message : String(err)}`,
          undefined,
          'error',
        );
      }
    });
    return {};
  },
);

// New chat in the sidebar: the chat for a plugin agents may use (its id),
// or a new one without a plugin (null). Returns its name, to pick it.
ipcMain.handle('add-chat', (event, plugin: unknown) => {
  if (!fromApp(event)) return { error: 'Not allowed.' };
  if (plugin !== null && typeof plugin !== 'string')
    return { error: 'Not allowed.' };
  try {
    return { name: openChat(plugin ?? undefined).name };
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) };
  }
});

// "Add project" in the sidebar: the user picks a folder in the Mac's own
// dialog (the window never sends a path). Returns why a folder was refused.
ipcMain.handle('add-project', async (event) => {
  if (!fromApp(event) || !mainWindow) return undefined;
  const picked = await dialog.showOpenDialog(mainWindow, {
    title: 'Add a project folder',
    properties: ['openDirectory', 'createDirectory'],
  });
  const chosen = picked.filePaths[0];
  if (picked.canceled || !chosen) return undefined;
  const problem = checkProjectFolder(
    chosen,
    config.projects,
    undefined,
    APP_DIR,
  );
  if (problem) return problem;
  updateConfig({
    projects: [...config.projects, { path: realpathSync(chosen) }],
  });
  return undefined;
});

// The code view, read-only. Only a project the user added, and only paths
// inside its folder (checked in projectFiles).
const projectRoot = (name: unknown) => codeViewRoot(projects(), name);

// The Plugins view: what's installed in the user's Claude Code, and which
// plugins agents may use. Listing starts nothing.
ipcMain.handle('list-plugins', (event) => {
  if (!fromApp(event)) throw new Error('Not allowed.');
  const inventory = readPluginInventory();
  const access = pluginAccess(config.allowedPlugins);
  const remotes = remoteServers(config.allowedPlugins, RUN_CLAUDE_DIR);
  return {
    ...inventory,
    plugins: inventory.plugins.map((p) =>
      access[p.id]
        ? {
            ...p,
            access: access[p.id],
            servers: p.servers.map((s) => {
              const remote = remotes.get(signInKey(p.id, s.name));
              if (!remote) return s;
              const signedIn = signIns.signedIn(remote.signInKey, remote.url);
              return { ...s, signIn: signedIn ? 'signed-in' : 'signed-out' };
            }),
          }
        : p,
    ),
  };
});

// An online server of an allowed plugin, as the window names it.
const remoteFor = (id: unknown, server: unknown) =>
  typeof id === 'string' && typeof server === 'string'
    ? remoteServers(config.allowedPlugins, RUN_CLAUDE_DIR).get(
        signInKey(id, server),
      )
    : undefined;

// Sign in to a plugin's online server: only by a click on its Sign in
// button, only for a plugin the user allowed. Opens its sign-in page in the
// user's browser; one sign-in at a time.
let cancelSignIn: (() => void) | undefined;
ipcMain.handle('sign-in-plugin-server', async (event, id, server) => {
  if (!fromApp(event)) return { error: 'Not allowed.' };
  const remote = remoteFor(id, server);
  if (!remote) return { error: 'Let agents use the plugin first.' };
  cancelSignIn?.();
  try {
    await signIn(
      signIns,
      remote.signInKey,
      remote.url,
      remote.label,
      (url) => shell.openExternal(url.href),
      { onStart: (cancel) => (cancelSignIn = cancel) },
    );
    return { ok: true };
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) };
  } finally {
    cancelSignIn = undefined;
  }
});

ipcMain.handle('sign-out-plugin-server', (event, id, server) => {
  if (!fromApp(event)) return false;
  const remote = remoteFor(id, server);
  if (!remote) return false;
  signIns.forget(remote.signInKey);
  return true;
});

// Whether the server answers with the saved sign-in (the Plugins view's
// live status). Never starts a sign-in.
ipcMain.handle('check-plugin-server', (event, id, server) => {
  if (!fromApp(event)) return { status: 'failed', reason: 'Not allowed.' };
  const remote = remoteFor(id, server);
  if (!remote)
    return { status: 'failed', reason: 'Let agents use the plugin first.' };
  return checkRemote(remote, savedLogin(remote));
});

// A plugin's switch in the Plugins view. Allowing it takes the user's own
// click twice: the switch, then Allow in the Mac's dialog, which says what
// the plugin runs. Neither the orchestrator nor voice can reach this.
// Turning it off needs no dialog.
ipcMain.handle('allow-plugin', async (event, id: unknown, allowed: unknown) => {
  if (!fromApp(event) || !mainWindow || typeof allowed !== 'boolean')
    return false;
  if (typeof id !== 'string') return false;
  if (!allowed) {
    if (!(id in config.allowedPlugins)) return false;
    const { [id]: _removed, ...rest } = config.allowedPlugins;
    return updateConfig({ allowedPlugins: rest });
  }
  const plugin = findPlugin(id);
  if (!plugin) return false;
  const fingerprint = pluginFingerprint(plugin);
  const { response } = await dialog.showMessageBox(mainWindow, {
    type: 'warning',
    message: `Let agents use ${plugin.displayName}?`,
    detail: consentDetail(plugin),
    buttons: ['Allow', 'Cancel'],
    defaultId: 1,
    cancelId: 1,
    noLink: true,
  });
  if (response !== 0) return false;
  // What was shown is what's allowed: if the plugin changed while the
  // dialog was open, ask again.
  const now = findPlugin(id);
  if (!now || pluginFingerprint(now) !== fingerprint) return false;
  return updateConfig({
    allowedPlugins: { ...config.allowedPlugins, [id]: fingerprint },
  });
});

ipcMain.handle('list-files', (event, project: unknown, dir: unknown) => {
  if (!fromApp(event)) throw new Error('Not allowed.');
  return listFiles(projectRoot(project), typeof dir === 'string' ? dir : '');
});

ipcMain.handle('read-file', (event, project: unknown, file: unknown) => {
  if (!fromApp(event) || typeof file !== 'string')
    throw new Error('Not allowed.');
  return readProjectFile(projectRoot(project), file);
});

ipcMain.handle('changed-files', (event, project: unknown) => {
  if (!fromApp(event)) throw new Error('Not allowed.');
  return changedFiles(projectRoot(project));
});

// Remove a project from the list: its running agents stop first (their
// folder is no longer one the user offered).
ipcMain.on('remove-project', (event, name: unknown) => {
  if (!fromApp(event) || typeof name !== 'string') return;
  const list = projects();
  const index = list.findIndex((p) => p.name === name);
  if (index < 0) return;
  for (const agent of manager?.list() ?? [])
    if (agent.project === name)
      manager?.stopAgent(agent.id, 'Stopped: the project was removed.');
  if (
    target &&
    ('project' in target
      ? target.project === name
      : manager?.get(target.agent)?.project === name)
  )
    target = undefined;
  // A chat's history goes with it: its lead's thread here (also under a
  // name the chat had before), then its file (a save still waiting
  // included), so nothing writes it back.
  const slug = list[index].chat && chatSlugOf(list[index].path);
  if (slug) {
    const forgotten = manager?.forget(name, slug) ?? [];
    if (target && 'agent' in target && forgotten.includes(target.agent))
      target = undefined;
    chatHistory?.remove(slug);
  }
  updateConfig({ projects: config.projects.filter((_, i) => i !== index) });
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

// The sidebar or a card picks who the chat box talks to: a project, an
// agent, or null for Home (the orchestrator). Only the window sets it, never
// voice.
ipcMain.on('set-target', (event, next: unknown) => {
  if (!fromApp(event)) return;
  if (next === null) target = undefined;
  else if (next && typeof next === 'object') {
    const pick = next as Record<string, unknown>;
    if (typeof pick.agent === 'string') {
      // A stopped agent is read-only, like an archived session: nothing can
      // be sent to it.
      if (!manager?.isRunning(pick.agent)) return;
      target = { agent: pick.agent };
    } else if (typeof pick.project === 'string') {
      const project = projects().find((p) => p.name === pick.project);
      if (!project || project.missing) return;
      target = { project: project.name };
    } else return;
  } else return;
  broadcast();
});

// Start again on a stopped card: the same agent id and first task, in its
// project's folder (the project must still be in the list).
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
  if (
    manager?.stopAgent(agentId) &&
    target &&
    'agent' in target &&
    target.agent === agentId
  ) {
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

// A slash command the user typed in the chat box, for whom it talks to:
// the only way one runs (send above goes as plain text). The request is
// checked here (a command name, one line of text after it), then against
// the agent's (or Home's) own list as it is now and the app's allowlist
// (slashCommands.ts).
ipcMain.on('run-command', async (event, name: unknown, args: unknown) => {
  if (!fromApp(event)) return;
  const request = commandRequest(name, args);
  if (!request) {
    // The chat box has already cleared it: say why it went nowhere, where
    // the user is looking.
    const text =
      "That command can't be sent: it's too long, or has a tab or line break in it.";
    const shown = targetName();
    if (shown) {
      targetNotice = { name: shown, text };
      broadcast();
    } else addTranscript('system', text, undefined, 'error');
    return;
  }
  await coreReady;
  try {
    if (!conversation) throw new Error('The orchestrator is not available.');
    conversation.command(request.name, request.args);
  } catch (err) {
    addTranscript(
      'system',
      err instanceof Error ? err.message : String(err),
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

// The built-in browser's panel: show or hide, where it is, and what it does.
ipcMain.on('browser-show', (event, visible) => {
  if (!fromApp(event) || typeof visible !== 'boolean') return;
  browserPanel?.show(visible);
});
ipcMain.on('browser-bounds', (event, rect) => {
  const bounds = parseRect(rect);
  if (fromApp(event) && bounds) browserPanel?.setBounds(bounds);
});
ipcMain.on('browser-navigate', (event, input) => {
  const text = parseAddress(input);
  if (fromApp(event) && text !== undefined) browserPanel?.navigate(text);
});
ipcMain.on('browser-back', (event) => {
  if (fromApp(event)) browserPanel?.back();
});
ipcMain.on('browser-forward', (event) => {
  if (fromApp(event)) browserPanel?.forward();
});
ipcMain.on('browser-reload', (event) => {
  if (fromApp(event)) browserPanel?.reload();
});

// The voice process, made once and then started and stopped.
function voiceProcess(): VoiceProcess {
  if (voice) return voice;
  const made = new VoiceProcess({
    voiceDir: voicePlaces.voiceDir,
    locateUv: () => findUv(existsSync, process.env.PATH, voicePlaces.bundledUv),
    extraEnv: voiceEnvExtra,
    bundledUv: voicePlaces.bundledUv,
    // Setup installed the packages without them: asking for them again
    // would need the network at every start.
    noDev: app.isPackaged,
    allowedOrigin: appOrigin(appPage),
    kokoroVoice: config.kokoroVoice,
    speechToText: () => config.speechToText,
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
// Voice mode (a spoken conversation) or dictation (speech into the chat box),
// or neither. The voice process runs for either, and stops for neither,
// which frees the microphone and its memory.
function setVoiceMode(mode: 'off' | 'dictation' | 'conversation'): void {
  if (quitting) return;
  // Without the voice models voice can't start: show the setup screen again
  // (so the user can download them) instead.
  if (mode !== 'off' && voiceSetup.check().status !== 'ready') {
    voiceSetupAsk = true;
    broadcast();
    return;
  }
  const wasSpeaking = voiceOn;
  voiceOn = mode === 'conversation';
  dictating = mode === 'dictation';
  bridge.setSpeaking(voiceOn);
  if (mode !== 'off') {
    // The macOS microphone prompt, the first time voice is used.
    if (!TEST_MODE && !askedForMic && process.platform === 'darwin') {
      askedForMic = true;
      void systemPreferences.askForMediaAccess('microphone');
    }
    voiceProcess().start();
    // Back from dictation to voice mode: one chime if requests the user
    // never heard still wait.
    if (voiceOn && !wasSpeaking && bridge.canSpeak) commands?.voiceBack();
  } else {
    void voice?.stop();
  }
  broadcast();
}

function setVoice(on: boolean): void {
  setVoiceMode(on ? 'conversation' : dictating ? 'dictation' : 'off');
}

ipcMain.on('set-voice', (event, on: unknown) => {
  if (!fromApp(event) || typeof on !== 'boolean') return;
  setVoice(on);
});

// The voice setup: all three only for the app's own window, and none takes
// an argument.
ipcMain.handle('start-voice-setup', (event) => {
  // Also on a healthy install: it checks every file again (Settings, Repair).
  if (!fromApp(event)) return;
  void voiceSetup.run().catch(() => {});
});

ipcMain.handle('decline-voice-setup', (event) => {
  if (!fromApp(event)) return;
  voiceSetupAsk = false;
  updateConfig({ voiceSetupDeclined: true });
  // After a failed attempt, back to "not set up".
  if (voiceSetup.state.status === 'error') voiceSetup.check();
  broadcast();
});

ipcMain.handle('cancel-voice-setup', (event) => {
  if (fromApp(event)) voiceSetup.cancel();
});

ipcMain.on('set-dictation', (event, on: unknown) => {
  if (!fromApp(event) || typeof on !== 'boolean') return;
  setVoiceMode(on ? 'dictation' : voiceOn ? 'conversation' : 'off');
});

const createWindow = () => {
  // Before the first paint, so a dark window never flashes white.
  nativeTheme.themeSource = config.theme;
  mainWindow = new BrowserWindow({
    width: 1200,
    height: 800,
    title: 'ClaudeGentic',
    // On a Mac, no title bar of its own: the app's top bar takes its place.
    ...windowChrome(process.platform, config.uiScale),
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#0a0c16' : '#f6f6fc',
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      // Tests sample audio levels on a 10 ms timer, even in the background.
      backgroundThrottling: !TEST_MODE,
    },
  });

  // The theme and UI size from Settings, again after every reload (Cmd+R
  // or Cmd+0 reset the zoom).
  mainWindow.webContents.on('did-finish-load', applyLook);
  // A reloading window has no panel to sit over: the native browser view is
  // hidden until the panel mounts again and shows it.
  mainWindow.webContents.on('did-start-navigation', (details) => {
    if (details.isMainFrame && !details.isSameDocument)
      browserPanel?.show(false);
  });
  // A window that stays blank (a first load cut short) is loaded again.
  watchWindowDraws(mainWindow.webContents);

  // The window only ever shows the app: no navigating away (for example by
  // dropping a file on it) and no new windows.
  mainWindow.webContents.on('will-navigate', (event) => event.preventDefault());
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));

  if (MAIN_WINDOW_VITE_DEV_SERVER_URL) {
    mainWindow.loadURL(MAIN_WINDOW_VITE_DEV_SERVER_URL);
  } else {
    mainWindow.loadFile(appPage.indexFile);
  }
  browserPanel = new BrowserPanel(mainWindow, broadcast, !app.isPackaged);
  mainWindow.on('closed', () => {
    browserPanel?.destroy();
    browserPanel = undefined;
    mainWindow = undefined;
  });
  // In full screen macOS hides the window buttons, so the page stops
  // leaving room for them.
  mainWindow.on('enter-full-screen', broadcast);
  mainWindow.on('leave-full-screen', broadcast);
};

app.whenReady().then(() => {
  allowMicrophoneOnly();
  // A packaged app takes its icon from the bundle; run from the source
  // (npm start), the Dock would show Electron's own, so it gets ours here.
  if (process.platform === 'darwin' && !app.isPackaged)
    app.dock?.setIcon(path.join(app.getAppPath(), 'assets', 'icon.png'));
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
  voiceSetup.cancel();
  orchestrator?.close();
  manager?.closeAll();
  chatHistory?.flush();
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
