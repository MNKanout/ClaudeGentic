// Exposes a narrow API to the renderer as `window.api`.
// See https://www.electronjs.org/docs/latest/tutorial/process-model#preload-scripts
import { contextBridge, ipcRenderer } from 'electron';
import type { AppState, Provider, RendererApi } from './shared/types';

const api: RendererApi = {
  send: (text) => ipcRenderer.send('send', text),
  getState: () => ipcRenderer.invoke('get-state'),
  onState: (callback) => {
    const listener = (_event: unknown, state: AppState) => callback(state);
    ipcRenderer.on('state', listener);
    return () => ipcRenderer.removeListener('state', listener);
  },
  getVoiceConnectInfo: () => ipcRenderer.invoke('voice-connect-info'),
  setGlobalMode: (mode) => ipcRenderer.send('set-global-mode', mode),
  setVoice: (on) => ipcRenderer.send('set-voice', on),
  saveSettings: (change) => ipcRenderer.send('save-settings', change),
  setOrchestratorModel: (model, effort) =>
    ipcRenderer.send('set-orchestrator-model', model ?? null, effort),
  setAgentModel: (project, model, effort) =>
    ipcRenderer.send('set-agent-model', project, model ?? null, effort),
  pickWorkspace: () => ipcRenderer.invoke('pick-workspace'),
  setAgentMode: (project, mode, confirmed) =>
    ipcRenderer.send(
      'set-agent-mode',
      project,
      mode ?? null,
      confirmed === true,
    ),
  answerApproval: (project, id, allow) =>
    ipcRenderer.send('answer-approval', project, id, allow),
  setTarget: (agentId) => ipcRenderer.send('set-target', agentId ?? null),
  startTask: (project, task, model, effort) =>
    ipcRenderer.send('start-task', project, task, model ?? null, effort),
  stopAgent: (agentId) => ipcRenderer.send('stop-agent', agentId),
  restartAgent: (agentId) => ipcRenderer.send('restart-agent', agentId),
  signIn: (provider: Provider) => ipcRenderer.invoke('sign-in', provider),
  signOut: () => ipcRenderer.invoke('sign-out'),
  switchProvider: (provider: Provider) =>
    ipcRenderer.invoke('switch-provider', provider),
  testMode: ipcRenderer.sendSync('test-mode') === true,
};

contextBridge.exposeInMainWorld('api', api);
