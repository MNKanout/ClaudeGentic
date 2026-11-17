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
};

export type AppState = {
  agents: AgentView[];
  transcript: TranscriptEntry[];
  orchestratorBusy: boolean;
};

// The narrow API the preload script exposes to the renderer as `window.api`.
export type RendererApi = {
  send(text: string): void;
  getState(): Promise<AppState>;
  onState(callback: (state: AppState) => void): () => void;
};
