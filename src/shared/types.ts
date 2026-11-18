// Types shared by the main process (Node) and the renderer (React).

export type AgentStatus = 'starting' | 'working' | 'idle' | 'error' | 'stopped';

export type ActivityEntry = { time: number; text: string };

export type AgentView = {
  project: string;
  status: AgentStatus;
  startedAt: number;
  activity: ActivityEntry[];
  lastResult?: string;
  error?: string;
};

export type TranscriptEntry = {
  time: number;
  speaker: 'you' | 'orchestrator' | 'system';
  text: string;
  // Set when the user said it rather than typed it.
  via?: 'voice';
};

// The local Python voice process (speech in and out).
export type VoiceState = {
  status: 'starting' | 'ready' | 'error' | 'stopped';
  text?: string;
  port?: number;
};

export type AppState = {
  agents: AgentView[];
  transcript: TranscriptEntry[];
  orchestratorBusy: boolean;
  voice: VoiceState;
};

// Where the renderer reaches the voice process, and the secret it must send.
export type VoiceConnectInfo = { url: string; secret: string };

// The narrow API the preload script exposes to the renderer as `window.api`.
export type RendererApi = {
  send(text: string): void;
  getState(): Promise<AppState>;
  onState(callback: (state: AppState) => void): () => void;
  getVoiceConnectInfo(): Promise<VoiceConnectInfo | undefined>;
  // True only when the app was started for an automated test.
  testMode: boolean;
};
