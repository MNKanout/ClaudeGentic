// Exposes a narrow API to the renderer as `window.api`.
// See https://www.electronjs.org/docs/latest/tutorial/process-model#preload-scripts
import { contextBridge, ipcRenderer } from 'electron';
import type { AppState, RendererApi } from './shared/types';

const api: RendererApi = {
  send: (text) => ipcRenderer.send('send', text),
  getState: () => ipcRenderer.invoke('get-state'),
  onState: (callback) => {
    const listener = (_event: unknown, state: AppState) => callback(state);
    ipcRenderer.on('state', listener);
    return () => ipcRenderer.removeListener('state', listener);
  },
  getVoiceConnectInfo: () => ipcRenderer.invoke('voice-connect-info'),
  testMode: ipcRenderer.sendSync('test-mode') === true,
};

contextBridge.exposeInMainWorld('api', api);
