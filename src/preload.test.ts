import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { RendererApi } from './shared/types';

const electronMock = vi.hoisted(() => {
  const send = vi.fn();
  const invoke = vi.fn();
  const sendSync = vi.fn(() => false);
  const on = vi.fn();
  const removeListener = vi.fn();
  const exposeInMainWorld = vi.fn();
  return {
    send,
    invoke,
    sendSync,
    on,
    removeListener,
    exposeInMainWorld,
  };
});

vi.mock('electron', () => ({
  contextBridge: { exposeInMainWorld: electronMock.exposeInMainWorld },
  ipcRenderer: {
    send: electronMock.send,
    invoke: electronMock.invoke,
    sendSync: electronMock.sendSync,
    on: electronMock.on,
    removeListener: electronMock.removeListener,
  },
}));

describe('preload RendererApi', () => {
  let api: RendererApi;

  beforeEach(async () => {
    vi.resetModules();
    electronMock.send.mockClear();
    electronMock.invoke.mockClear();
    electronMock.on.mockClear();
    electronMock.removeListener.mockClear();
    electronMock.exposeInMainWorld.mockClear();
    await import('./preload');
    api = electronMock.exposeInMainWorld.mock.calls[0][1] as RendererApi;
  });

  it('exposes window.api and translates undefined model/project/mode to null while preserving effort undefined vs null', () => {
    expect(electronMock.exposeInMainWorld).toHaveBeenCalledWith(
      'api',
      expect.any(Object),
    );

    api.setOrchestratorModel(undefined, 'high');
    expect(electronMock.send).toHaveBeenLastCalledWith(
      'set-orchestrator-model',
      null,
      'high',
    );

    api.setOrchestratorModel('opus', null);
    expect(electronMock.send).toHaveBeenLastCalledWith(
      'set-orchestrator-model',
      'opus',
      null,
    );

    api.setOrchestratorModel('sonnet', undefined);
    expect(electronMock.send).toHaveBeenLastCalledWith(
      'set-orchestrator-model',
      'sonnet',
      undefined,
    );

    api.setAgentModel('billing', undefined, null);
    expect(electronMock.send).toHaveBeenLastCalledWith(
      'set-agent-model',
      'billing',
      null,
      null,
    );

    api.setAgentModel('billing', 'gemini-4-neon', 'xhigh');
    expect(electronMock.send).toHaveBeenLastCalledWith(
      'set-agent-model',
      'billing',
      'gemini-4-neon',
      'xhigh',
    );

    api.setBackend('local', 'ibm/granite-4.2-8b');
    expect(electronMock.invoke).toHaveBeenLastCalledWith(
      'set-backend',
      'local',
      'ibm/granite-4.2-8b',
    );

    api.setBackend('claude');
    expect(electronMock.invoke).toHaveBeenLastCalledWith(
      'set-backend',
      'claude',
      null,
    );

    api.saveSettings({
      orchestratorModel: 'opus',
      orchestratorEffort: null,
      agentModel: null,
      speechToText: 'whisper',
    });
    expect(electronMock.send).toHaveBeenLastCalledWith('save-settings', {
      orchestratorModel: 'opus',
      orchestratorEffort: null,
      agentModel: null,
      speechToText: 'whisper',
    });

    api.setTarget({ project: 'billing' });
    expect(electronMock.send).toHaveBeenLastCalledWith('set-target', {
      project: 'billing',
    });
    api.setTarget(undefined);
    expect(electronMock.send).toHaveBeenLastCalledWith('set-target', null);

    api.removeProject('billing');
    expect(electronMock.send).toHaveBeenLastCalledWith(
      'remove-project',
      'billing',
    );

    // A slash command has its own channel: send() never runs one.
    api.runCommand('compact', 'keep the plan');
    expect(electronMock.send).toHaveBeenLastCalledWith(
      'run-command',
      'compact',
      'keep the plan',
    );

    api.stopAgent('billing#2');
    expect(electronMock.send).toHaveBeenLastCalledWith(
      'stop-agent',
      'billing#2',
    );
  });

  it('registers and unsubscribes onState listeners cleanly', () => {
    const cb = vi.fn();
    const dispose = api.onState(cb);
    expect(electronMock.on).toHaveBeenCalledWith('state', expect.any(Function));
    const listener = electronMock.on.mock.calls[0][1] as (
      e: unknown,
      s: unknown,
    ) => void;
    listener({}, { fake: true });
    expect(cb).toHaveBeenCalledWith({ fake: true });
    dispose();
    expect(electronMock.removeListener).toHaveBeenCalledWith('state', listener);
  });

  it('passes the request chime on with nothing from main, and unsubscribes', () => {
    const cb = vi.fn();
    const dispose = api.onRequestChime(cb);
    expect(electronMock.on).toHaveBeenCalledWith(
      'request-chime',
      expect.any(Function),
    );
    const listener = electronMock.on.mock.calls[0][1] as (
      ...args: unknown[]
    ) => void;
    listener({}, 'anything');
    expect(cb).toHaveBeenCalledTimes(1);
    expect(cb).toHaveBeenCalledWith();
    dispose();
    expect(electronMock.removeListener).toHaveBeenCalledWith(
      'request-chime',
      listener,
    );
  });

  it('asks main whether a test wants the voice setup screen, and says no by default', () => {
    expect(electronMock.sendSync).toHaveBeenCalledWith('test-voice-setup');
    expect(api.testVoiceSetup).toBe(false);
  });

  it('starts, declines and cancels the voice setup on their own channels, without arguments', () => {
    api.startVoiceSetup();
    expect(electronMock.invoke).toHaveBeenLastCalledWith('start-voice-setup');
    api.declineVoiceSetup();
    expect(electronMock.invoke).toHaveBeenLastCalledWith('decline-voice-setup');
    api.cancelVoiceSetup();
    expect(electronMock.invoke).toHaveBeenLastCalledWith('cancel-voice-setup');
  });
});
