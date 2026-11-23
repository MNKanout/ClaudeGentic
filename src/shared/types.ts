// Types shared by the main process (Node) and the renderer (React).

// Supported coding agent providers.
export const PROVIDERS = ['claude', 'antigravity'] as const;
export type Provider = (typeof PROVIDERS)[number];

// Canonical thinking / reasoning effort levels supported across providers.
export const EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
export type EffortLevel = (typeof EFFORT_LEVELS)[number];

export type ModelOption = {
  // Wire model ID (for Antigravity: base model value like 'gemini-4-neon' or
  // 'gemini-3.8-flash'; for Claude: SDK value like 'haiku', 'sonnet', 'opus',
  // or full model ID).
  id: string;
  name: string;
  // Supported thinking/effort levels for this model; empty/undefined if fixed
  // or unsupported (e.g. Antigravity Orchestrator models have a fixed budget).
  efforts?: EffortLevel[];
};

export type AuthStatus =
  | 'checking'
  | 'signed-out'
  | 'signing-in'
  | 'signed-in'
  | 'error';

export type AuthState = {
  provider?: Provider;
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
  time: number;
};

export type ActivityEntry = { time: number; text: string };

export type AgentView = {
  // Unique agent/subagent identifier (for the first agent in a project this
  // equals `project`, e.g. "billing"; additional concurrent task subagents in
  // the same project get "billing#2", "billing#3", etc.).
  id: string;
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
  effort?: EffortLevel;
  approvals: ApprovalView[];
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

export type AppState = {
  auth: AuthState;
  // Project folder names inside the configured workspace.
  projects: string[];
  agents: AgentView[];
  transcript: TranscriptEntry[];
  orchestratorBusy: boolean;
  voice: VoiceState;
  // Whether the user turned voice on (it starts off). Off: no microphone, no
  // speech, no voice process.
  voiceOn: boolean;
  // The mode new agents get when neither they nor their project set one.
  globalMode: Mode;
  // Live models offered by the active provider session (fetched from agy acp
  // or Claude SDK supportedModels()).
  availableModels: ModelOption[];
  // Current live model and effort of the orchestrator (may be changed live
  // from the chat bar or Settings).
  orchestratorModel?: string;
  orchestratorEffort?: EffortLevel;
  // What the Settings panel shows and changes.
  settings: Settings;
  // The agent the user is talking to (its card was clicked), if any.
  target?: string;
  // A problem with ~/.voice-orchestrator/config.json (the defaults are used).
  configError?: string;
};

// The most agents the Settings panel lets run at once. Each one is a Claude
// Code process, so too many can exhaust the Mac's memory.
export const MAX_AGENTS_LIMIT = 12;

// The settings the Settings panel shows and changes (saved to the config
// file). Model & effort fields reflect the active provider.
export type Settings = {
  // How many agents may run at once.
  maxAgents: number;
  // The folder agents work in (the whole folder, or a project folder inside
  // it), and the only one they can read or change.
  workspace: string;
  orchestratorModel?: string;
  orchestratorEffort?: EffortLevel;
  agentModel?: string;
  agentEffort?: EffortLevel;
};

export type SettingsChange = {
  maxAgents?: number;
  orchestratorModel?: string | null;
  orchestratorEffort?: EffortLevel | null;
  agentModel?: string | null;
  agentEffort?: EffortLevel | null;
};

// Where the renderer reaches the voice process, and the secret it must send.
export type VoiceConnectInfo = { url: string; secret: string };

// The narrow API the preload script exposes to the renderer as `window.api`.
export type RendererApi = {
  send(text: string): void;
  getState(): Promise<AppState>;
  onState(callback: (state: AppState) => void): () => void;
  getVoiceConnectInfo(): Promise<VoiceConnectInfo | undefined>;
  setGlobalMode(mode: Mode): void;
  // The voice switch: on starts the voice process (and the microphone),
  // off stops it and releases the microphone.
  setVoice(on: boolean): void;
  // The Settings panel saves maxAgents and the active provider's model/effort
  // defaults; the workspace is picked in the Mac's folder dialog (pickWorkspace).
  saveSettings(change: SettingsChange): void;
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
  // Opens the folder dialog. Resolves to why the folder was refused, if it
  // was.
  pickWorkspace(): Promise<string | undefined>;
  // mode undefined: back to the project's or global mode. Bypass needs
  // confirmed (the user confirmed it on the card).
  setAgentMode(
    project: string,
    mode: Mode | undefined,
    confirmed?: boolean,
  ): void;
  answerApproval(project: string, id: string, allow: boolean): void;
  // Talk to this agent instead of the orchestrator; undefined to stop.
  setTarget(agentId: string | undefined): void;
  // Start a new parallel task subagent inside a project folder.
  startTask(
    project: string,
    task: string,
    model?: string,
    effort?: EffortLevel | null,
  ): void;
  // Stop/retire an individual running subagent by its id.
  stopAgent(agentId: string): void;
  // Start a stopped agent again (same id, its first task).
  restartAgent(agentId: string): void;
  // Standalone provider authentication.
  signIn(provider: Provider): Promise<void>;
  signOut(): Promise<void>;
  switchProvider(provider: Provider): Promise<void>;
  // True only when the app was started for an automated test.
  testMode: boolean;
};
