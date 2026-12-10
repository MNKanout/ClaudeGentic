// Exposes a narrow API to the renderer as `window.api`.
// See https://www.electronjs.org/docs/latest/tutorial/process-model#preload-scripts
import { contextBridge, ipcRenderer } from 'electron';
import type { AppState, RendererApi } from './shared/types';

const api: RendererApi = {
  send: (text) => ipcRenderer.send('send', text),
  runCommand: (name, args) => ipcRenderer.send('run-command', name, args),
  getState: () => ipcRenderer.invoke('get-state'),
  onState: (callback) => {
    const listener = (_event: unknown, state: AppState) => callback(state);
    ipcRenderer.on('state', listener);
    return () => ipcRenderer.removeListener('state', listener);
  },
  getVoiceConnectInfo: () => ipcRenderer.invoke('voice-connect-info'),
  setGlobalMode: (mode) => ipcRenderer.send('set-global-mode', mode),
  setVoice: (on) => ipcRenderer.send('set-voice', on),
  setDictation: (on) => ipcRenderer.send('set-dictation', on),
  onDictation: (callback) => {
    const listener = (_event: unknown, text: string) => callback(text);
    ipcRenderer.on('dictation', listener);
    return () => ipcRenderer.removeListener('dictation', listener);
  },
  saveSettings: (change) => ipcRenderer.send('save-settings', change),
  listPlugins: () => ipcRenderer.invoke('list-plugins'),
  allowPlugin: (id: string, allowed: boolean) =>
    ipcRenderer.invoke('allow-plugin', id, allowed),
  signInPluginServer: (id: string, server: string) =>
    ipcRenderer.invoke('sign-in-plugin-server', id, server),
  signOutPluginServer: (id: string, server: string) =>
    ipcRenderer.invoke('sign-out-plugin-server', id, server),
  checkPluginServer: (id: string, server: string) =>
    ipcRenderer.invoke('check-plugin-server', id, server),
  setOrchestratorModel: (model, effort) =>
    ipcRenderer.send('set-orchestrator-model', model ?? null, effort),
  setAgentModel: (project, model, effort) =>
    ipcRenderer.send('set-agent-model', project, model ?? null, effort),
  listLocalModels: () => ipcRenderer.invoke('list-local-models'),
  setBackend: (backend, model) =>
    ipcRenderer.invoke('set-backend', backend, model ?? null),
  addProject: () => ipcRenderer.invoke('add-project'),
  addChat: (plugin: string | null) => ipcRenderer.invoke('add-chat', plugin),
  removeProject: (name) => ipcRenderer.send('remove-project', name),
  listFiles: (project, dir) => ipcRenderer.invoke('list-files', project, dir),
  readFile: (project, file) => ipcRenderer.invoke('read-file', project, file),
  changedFiles: (project) => ipcRenderer.invoke('changed-files', project),
  setAgentMode: (project, mode, confirmed) =>
    ipcRenderer.send(
      'set-agent-mode',
      project,
      mode ?? null,
      confirmed === true,
    ),
  answerApproval: (project, id, allow) =>
    ipcRenderer.send('answer-approval', project, id, allow),
  onRequestChime: (callback) => {
    const listener = () => callback();
    ipcRenderer.on('request-chime', listener);
    return () => ipcRenderer.removeListener('request-chime', listener);
  },
  onBrowserReveal: (callback) => {
    const listener = () => callback();
    ipcRenderer.on('browser-reveal', listener);
    return () => ipcRenderer.removeListener('browser-reveal', listener);
  },
  setTarget: (target) => ipcRenderer.send('set-target', target ?? null),
  stopAgent: (agentId) => ipcRenderer.send('stop-agent', agentId),
  restartAgent: (agentId) => ipcRenderer.send('restart-agent', agentId),
  startVoiceSetup: () => ipcRenderer.invoke('start-voice-setup'),
  declineVoiceSetup: () => ipcRenderer.invoke('decline-voice-setup'),
  cancelVoiceSetup: () => ipcRenderer.invoke('cancel-voice-setup'),
  signIn: () => ipcRenderer.invoke('sign-in'),
  signOut: () => ipcRenderer.invoke('sign-out'),
  browserShow: (visible) => ipcRenderer.send('browser-show', visible),
  browserBounds: (rect) => ipcRenderer.send('browser-bounds', rect),
  browserNavigate: (input) => ipcRenderer.send('browser-navigate', input),
  browserBack: () => ipcRenderer.send('browser-back'),
  browserForward: () => ipcRenderer.send('browser-forward'),
  browserReload: () => ipcRenderer.send('browser-reload'),
  testMode: ipcRenderer.sendSync('test-mode') === true,
  testVoiceSetup: ipcRenderer.sendSync('test-voice-setup') === true,
};

contextBridge.exposeInMainWorld('api', api);
