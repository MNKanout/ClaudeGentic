// Types shared by the main process (Node) and the renderer (React).

import type { LocalExtras } from './localExtras';

// Thinking / reasoning effort levels.
export const EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
export type EffortLevel = (typeof EFFORT_LEVELS)[number];

export type ModelOption = {
  // SDK model value such as 'haiku', 'sonnet', 'opus', or a full model ID.
  id: string;
  name: string;
  // Supported thinking/effort levels for this model; empty/undefined if fixed
  // or unsupported.
  efforts?: EffortLevel[];
  // Whether it can run Auto mode, when Claude Code says (it turns Auto off
  // on a model that can't).
  supportsAutoMode?: boolean;
};

export type AuthStatus =
  | 'checking'
  | 'signed-out'
  | 'signing-in'
  | 'signed-in'
  | 'error';

export type AuthState = {
  status: AuthStatus;
  account?: string;
  plan?: string;
  error?: string;
};

export type AgentStatus = 'starting' | 'working' | 'idle' | 'error' | 'stopped';

// Permission modes, from strictest to loosest. Manual asks before anything
// risky; Accept edits lets the agent change files in its project; Auto lets
// Claude's classifier decide; Bypass never asks.
export const MODES = ['manual', 'acceptEdits', 'auto', 'bypass'] as const;
export type Mode = (typeof MODES)[number];

// Where an agent's mode comes from: its own override (card or voice), its
// project's entry in the config file, or the global mode.
export type ModeSource = 'agent' | 'project' | 'global';

// A tool call waiting for the user's yes or no.
export type ApprovalView = {
  id: string;
  // What it wants to do, from fixed phrases ("run npm"). This is what is
  // spoken.
  action: string;
  // The call in one line ("Bash: npm install"), for the activity log.
  detail: string;
  // The whole call (the full command, or every input field), shown on the
  // card so the user sees exactly what they allow.
  full: string;
  // A shell command's other fields ("run_in_background: true"), shown
  // apart so they can't scroll out of sight.
  extras?: string;
  // Why Claude Code asked, in short ("Reads outside the working
  // directories are blocked…"), when it says. Never spoken.
  reason?: string;
  // The short card's first line: what it is ("Shell command", "Job Agento
  // · save cv") and what it's for, in the agent's own words (its
  // description: model text, shown as a quote, never spoken).
  kind?: string;
  purpose?: string;
  // The second line: what it may touch, worked out by the app from the
  // call itself ("uses the internet", "edits src/x.ts"). Empty never
  // means safe.
  effects?: string[];
  time: number;
};

// One line of an agent's activity. kind says who it is from, so the chat pane
// can show the agent's conversation: the task and your messages, the
// orchestrator's, the agent's replies, its tool calls, and the rest.
export const ACTIVITY_KINDS = [
  'task',
  'you',
  'orchestrator',
  'agent',
  'tool',
  'result',
  'error',
  'note',
] as const;
export type ActivityKind = (typeof ACTIVITY_KINDS)[number];
export type ActivityEntry = { time: number; text: string; kind?: ActivityKind };

// A helper an agent (a lead) started: Claude Code's own sub agent, working
// in the same folder and handing its full result back to the lead.
export type HelperView = {
  id: string;
  // What the lead asked it to do (its short description).
  description: string;
  // Its kind ("general-purpose", or a plugin's agent like "jobagento:cvWriter").
  type?: string;
  status: 'working' | 'done' | 'failed' | 'stopped';
  startedAt: number;
  endedAt?: number;
  // Its last step, while working ("Read", "WebFetch").
  lastTool?: string;
  // How it ended, in a line.
  summary?: string;
};

export type AgentView = {
  // Unique agent/subagent identifier (for the first agent in a project this
  // equals `project`, e.g. "billing"; additional concurrent task subagents in
  // the same project get "billing#2", "billing#3", etc.).
  id: string;
  // Its made-up name, like its bot: no two agents on screen share one, and
  // it keeps it when started again (src/shared/agentLook.ts).
  name: string;
  project: string;
  // Short human-readable task title / summary (first task assigned to this subagent).
  task: string;
  status: AgentStatus;
  startedAt: number;
  activity: ActivityEntry[];
  lastResult?: string;
  error?: string;
  mode: Mode;
  modeSource: ModeSource;
  // The mode it would have without its own override.
  defaultMode: Mode;
  model?: string;
  // The model its session reports it runs on (when no model is picked, the
  // default Claude Code chose).
  activeModel?: string;
  effort?: EffortLevel;
  // Its session runs on this local model (LM Studio, on this Mac) instead of
  // the Max plan. Fixed for the session: switching starts it fresh.
  local?: string;
  approvals: ApprovalView[];
  // The helpers it started, newest last (finished ones are kept for a while).
  helpers?: HelperView[];
  // When the orchestrator last handed it work, and when its report last went
  // up to the orchestrator (the Flow view's moving links).
  lastOrder?: number;
  lastReport?: number;
  // How full its context is, 0 to 100, as of its last turn.
  contextPercent?: number;
  // A chat's lead from before the app restarted: nothing runs, its thread
  // is kept, and a message to its chat continues the conversation.
  restored?: true;
};

export type TranscriptEntry = {
  time: number;
  speaker: 'you' | 'orchestrator' | 'system';
  text: string;
  // Set when the user said it rather than typed it.
  via?: 'voice';
  // A system line about something that went wrong (shown in red).
  tone?: 'error';
};

// The local Python voice process (speech in and out).
export type VoiceState = {
  status: 'starting' | 'ready' | 'error' | 'stopped';
  text?: string;
  port?: number;
};

// Whether the voice models and the Python environment they run in are on
// this Mac, and the download that puts them there.
export type VoiceSetupState = {
  status: 'checking' | 'needed' | 'running' | 'ready' | 'error';
  // While running: installing the Python packages, or the speech models.
  step?: 'packages' | 'models';
  // The model download so far, and its whole size (bytes).
  bytes?: number;
  total?: number;
  // What to show: the step's name while running, or what went wrong.
  text?: string;
  // Free space on the disk the app keeps its data on (bytes), if known.
  freeBytes?: number;
};

// A project the user added: a folder anywhere, which its agents are locked
// inside. name is the folder's name (with its parent's when two clash).
export type ProjectInfo = {
  name: string;
  path: string;
  missing?: boolean;
  // A chat: not a folder the user added but one the app made for it, in
  // ~/.claude/claudegentic, for a plugin (its id) or none.
  chat?: true;
  plugin?: string;
};

// The code view: a project's files and what changed since the last commit.
export type FileEntry = {
  name: string;
  path: string;
  dir: boolean;
  heavy?: boolean;
};
export type ChangedFile = { path: string; status: 'M' | 'A' | 'D' };
export type FileView = {
  path: string;
  // The file now ('' when deleted, too large or binary).
  text: string;
  // The file in the last commit, if it was there (a git project).
  before?: string;
  deleted?: boolean;
  tooLarge?: boolean;
  binary?: boolean;
  // The file is in a git repository (it may still be ignored by git; the
  // changed-files list says what changed).
  inRepo?: boolean;
};

// Who the chat box talks to: nothing (Home, the orchestrator), a project
// (its latest running agent, or a new one), or one agent.
export type ChatTarget = { project: string } | { agent: string };

// A slash command the chat box offers (/compact, a plugin's command), as
// main lets it run: only the ones it allows are ever sent to the window.
export type SlashCommandView = {
  // Without the slash ("compact", "jobagento:find-and-apply").
  name: string;
  description: string;
  // What it takes after its name ("<file>"), if anything.
  argumentHint?: string;
  // Other names that run it ("cost" for usage).
  aliases?: string[];
};

export type AppState = {
  auth: AuthState;
  // The projects the user added, in the order they were added.
  projects: ProjectInfo[];
  agents: AgentView[];
  transcript: TranscriptEntry[];
  orchestratorBusy: boolean;
  // What it's answering: the user's words, or a lead's report.
  orchestratorTurn?: 'user' | 'report';
  voice: VoiceState;
  // The voice models' download, and whether the user said "Not now" to its
  // first-run question (it is asked again when they turn voice on).
  voiceSetup: VoiceSetupState;
  voiceSetupDeclined: boolean;
  // Whether the user turned voice on (it starts off). Off: no microphone, no
  // speech, no voice process.
  voiceOn: boolean;
  // Whether the user is dictating: the mic in the chat box is on, and what
  // they say lands in the chat box instead of being sent. Never with voiceOn.
  dictating: boolean;
  // The mode new agents get when neither they nor their project set one.
  globalMode: Mode;
  // Models the Claude SDK offers (supportedModels()).
  availableModels: ModelOption[];
  // Current live model and effort of the orchestrator (may be changed live
  // from the chat bar or Settings).
  orchestratorModel?: string;
  orchestratorEffort?: EffortLevel;
  // What the Settings panel shows and changes.
  settings: Settings;
  // The project or agent the chat box talks to; none: Home (the orchestrator).
  target?: ChatTarget;
  // Why the last message to it wasn't delivered (shown in its conversation).
  targetNotice?: string;
  // The slash commands the chat box may run for whom it talks to: its
  // running agent's, or Home's. None: no agent runs for it, or its commands
  // aren't listed yet.
  commands?: SlashCommandView[];
  // A problem with ~/.claudegentic/config.json (the defaults are used).
  configError?: string;
  // What everything runs on, and the local model picked for Local (kept
  // while on Claude, for the next switch).
  backend: Backend;
  localModel?: string;
  // How full the orchestrator's context is (0 to 100), as of its last turn.
  homeContext?: number;
  // The plan's 5-hour and weekly usage, as of the last turn anywhere.
  planUsage?: PlanUsage;
  // On a Mac the window has no title bar of its own: the app's top bar moves
  // the window, and the window buttons sit at its left. Not set: the
  // system's normal frame.
  blendedBar?: boolean;
  // The window fills the screen. macOS hides the window buttons then, so
  // the top bar needn't leave room for them.
  fullScreen?: boolean;
  // The built-in browser, once a page has been opened in it.
  browser?: BrowserState;
};

// What the browser panel shows: the page's address and title, and which of
// the buttons work.
export type BrowserState = {
  url: string;
  title: string;
  loading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
};

// One usage limit: how much is used (0 to 100), and when it starts over.
export type UsageWindow = { percent: number; resetsAt?: number };
export type PlanUsage = { fiveHour?: UsageWindow; weekly?: UsageWindow };

// The most agents the Settings panel lets run at once. Each one is a Claude
// Code process, so too many can exhaust the Mac's memory.
export const MAX_AGENTS_LIMIT = 12;

// Light, Dark, or follow the Mac (System).
export const THEMES = ['system', 'light', 'dark'] as const;
export type Theme = (typeof THEMES)[number];
// How big the whole window's UI is drawn (the zoom factor).
export const UI_SCALES = [0.9, 1, 1.1, 1.25] as const;
export type UiScale = (typeof UI_SCALES)[number];
// The speech-to-text model the voice process loads: Parakeet or Whisper.
export const SPEECH_TO_TEXT = ['parakeet', 'whisper'] as const;
export type SpeechToText = (typeof SPEECH_TO_TEXT)[number];
// What everything runs on: Claude (the Max plan), or a local model served by
// LM Studio on this Mac.
export const BACKENDS = ['claude', 'local'] as const;
export type Backend = (typeof BACKENDS)[number];

// A model LM Studio has: whether it is loaded, and with what context (LM
// Studio says; another server gives the id only).
export type LocalModelInfo = { id: string; loaded?: boolean; context?: number };

// The settings the Settings panel shows and changes (saved to the config
// file).
export type Settings = {
  // How many agents may run at once.
  maxAgents: number;
  theme: Theme;
  uiScale: UiScale;
  speechToText: SpeechToText;
  orchestratorModel?: string;
  orchestratorEffort?: EffortLevel;
  agentModel?: string;
  agentEffort?: EffortLevel;
  // What local agents get on top of their lean start.
  localExtras?: LocalExtras;
};

export type SettingsChange = {
  maxAgents?: number;
  theme?: Theme;
  uiScale?: UiScale;
  speechToText?: SpeechToText;
  orchestratorModel?: string | null;
  orchestratorEffort?: EffortLevel | null;
  agentModel?: string | null;
  agentEffort?: EffortLevel | null;
  // Only the switches that changed.
  localExtras?: Partial<LocalExtras>;
};

// --- The Plugins view (what's installed in the user's Claude Code) ---------

// A tool server (MCP): a local program the CLI starts, or an online service.
// Never its keys, tokens, environment or headers: only whether it uses one.
export type ToolServerView = {
  name: string;
  kind: 'local' | 'online';
  // Local: the program it runs ("python3 scripts/playwright_mcp.py").
  // Online: its address, without any query string.
  runs: string;
  usesKey?: boolean;
  // It looks like it opens and controls a web browser (Playwright and such).
  browser?: boolean;
  // Standalone servers: "All folders", or the one folder it's set up for.
  scope?: string;
  // An online server of a plugin agents may use: whether the app holds a
  // sign-in for it (the login itself never leaves the main process).
  signIn?: 'signed-in' | 'signed-out';
};

// Whether an online server answers with the app's sign-in.
export type ServerCheck =
  | { status: 'connected'; tools: number }
  | { status: 'needs-sign-in' }
  | { status: 'failed'; reason: string };

export type PluginPart = { name: string; description?: string };

// Whether agents in this app may use a plugin: allowed by the user, or
// allowed before it changed (an update), which asks again.
export type PluginAccess = 'allowed' | 'changed';

export type PluginView = {
  // As Claude Code knows it: "jobagento@jobagento".
  id: string;
  name: string;
  displayName: string;
  version?: string;
  description?: string;
  author?: string;
  homepage?: string;
  marketplace: string;
  // Whether it's turned on in the user's Claude Code (not in this app).
  enabledInClaudeCode: boolean;
  // Whether this app's agents may use it. None: not allowed.
  access?: PluginAccess;
  // A data: URL of its own icon, if it ships one.
  icon?: string;
  // Where it's installed, with ~ for the home folder.
  folder: string;
  skills: PluginPart[];
  commands: PluginPart[];
  agents: PluginPart[];
  // The events its hooks run on ("PreToolUse").
  hooks: string[];
  servers: ToolServerView[];
  // Part of it couldn't be read.
  problem?: string;
};

export type BuiltInToolView = {
  name: string;
  description: string;
  // What it can reach from an agent in this app.
  reach: string;
};

export type PluginInventory = {
  plugins: PluginView[];
  // Tool servers added to Claude Code outside any plugin.
  servers: ToolServerView[];
  builtIn: BuiltInToolView[];
  // Claude Code's plugin list couldn't be read.
  problem?: string;
};

// Where the renderer reaches the voice process, and the secret it must send.
export type VoiceConnectInfo = { url: string; secret: string };

// The narrow API the preload script exposes to the renderer as `window.api`.
export type RendererApi = {
  send(text: string): void;
  // A slash command the user typed in the chat box (name without the
  // slash), for whom it talks to. The only way one runs: whatever send()
  // carries goes as plain text.
  runCommand(name: string, args: string): void;
  getState(): Promise<AppState>;
  onState(callback: (state: AppState) => void): () => void;
  getVoiceConnectInfo(): Promise<VoiceConnectInfo | undefined>;
  setGlobalMode(mode: Mode): void;
  // The voice switch: on starts the voice process (and the microphone),
  // off stops it and releases the microphone.
  setVoice(on: boolean): void;
  // Dictation: on starts the voice process if needed; what the user says
  // then arrives through onDictation instead of being sent.
  setDictation(on: boolean): void;
  onDictation(callback: (text: string) => void): () => void;
  // The Settings panel saves maxAgents and the model/effort
  // defaults. Projects are added with addProject.
  saveSettings(change: SettingsChange): void;
  // What's installed in the user's Claude Code (read-only).
  listPlugins(): Promise<PluginInventory>;
  // Let agents use a plugin (after the Mac's own confirmation) or stop.
  // Resolves to whether it changed.
  allowPlugin(id: string, allowed: boolean): Promise<boolean>;
  // Sign in to an allowed plugin's online server (opens the browser), sign
  // out, or check that it answers.
  signInPluginServer(
    id: string,
    server: string,
  ): Promise<{ ok: true } | { error: string }>;
  signOutPluginServer(id: string, server: string): Promise<boolean>;
  checkPluginServer(id: string, server: string): Promise<ServerCheck>;
  // Live-switch the orchestrator's model and/or effort from the chat bar.
  setOrchestratorModel(
    model: string | undefined,
    effort?: EffortLevel | null,
  ): void;
  // Live-switch an agent's model and/or effort from its card or the chat bar.
  setAgentModel(
    project: string,
    model: string | undefined,
    effort?: EffortLevel | null,
  ): void;
  // The models the local server (LM Studio, on this Mac) lists, or why
  // there are none.
  listLocalModels(): Promise<{ models: LocalModelInfo[] } | { error: string }>;
  // The Claude | Local switch: everything starts again on it (Local on
  // `model`). Resolves to why not, if it wasn't switched.
  setBackend(backend: Backend, model?: string): Promise<{ error?: string }>;
  // Opens the folder dialog to add a project. Resolves to why the folder was
  // refused, if it was.
  addProject(): Promise<string | undefined>;
  // A new chat for an allowed plugin (its id), or without one (null); for
  // a plugin that has its chat already, that one. Resolves to its name.
  addChat(plugin: string | null): Promise<{ name: string } | { error: string }>;
  // Stops the project's agents and removes it from the list.
  removeProject(name: string): void;
  // The code view, read-only: a folder's entries, a file (now and in the
  // last commit), and the files changed since the last commit.
  listFiles(project: string, dir: string): Promise<FileEntry[]>;
  readFile(project: string, file: string): Promise<FileView>;
  changedFiles(
    project: string,
  ): Promise<{ git: boolean; files: ChangedFile[] }>;
  // mode undefined: back to the project's or global mode. Bypass needs
  // confirmed (the user confirmed it on the card).
  setAgentMode(
    project: string,
    mode: Mode | undefined,
    confirmed?: boolean,
  ): void;
  answerApproval(project: string, id: string, allow: boolean): void;
  // A new approval request is waiting: the window plays a short chime
  // (main sends at most one every few seconds). Returns the unsubscribe.
  onRequestChime(callback: () => void): () => void;
  // An agent opened or moved the browser's page: show the Browser tab.
  onBrowserReveal(callback: () => void): () => void;
  // Talk to this project or agent instead of the orchestrator; undefined:
  // back to Home.
  setTarget(target: ChatTarget | undefined): void;
  // Stop/retire an individual running subagent by its id.
  stopAgent(agentId: string): void;
  // Start a stopped agent again (same id, its first task).
  restartAgent(agentId: string): void;
  // The voice setup: download the voice models and their Python packages,
  // say "Not now" (asked once; Settings can still start it), or stop it
  // (a later start picks up where it was).
  startVoiceSetup(): Promise<void>;
  declineVoiceSetup(): Promise<void>;
  cancelVoiceSetup(): Promise<void>;
  // The app's own Claude login.
  signIn(): Promise<void>;
  signOut(): Promise<void>;
  // The built-in browser (Browser view). The native view sits where the
  // panel's rectangle (in CSS pixels, from getBoundingClientRect) is, and is
  // hidden whenever the panel is not on screen. navigate takes what the user
  // typed: an address or a search.
  browserShow(visible: boolean): void;
  browserBounds(rect: {
    x: number;
    y: number;
    width: number;
    height: number;
  }): void;
  browserNavigate(input: string): void;
  browserBack(): void;
  browserForward(): void;
  browserReload(): void;
  // True only when the app was started for an automated test.
  testMode: boolean;
  // True only when an automated test of the voice setup screen asked for it
  // to show (test mode hides it otherwise).
  testVoiceSetup: boolean;
};
