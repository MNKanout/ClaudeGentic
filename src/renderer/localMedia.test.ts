import { describe, expect, it, vi } from 'vitest';
import { LocalMediaManager, MIC_CONSTRAINTS } from './localMedia';

function fakeMedia() {
  const track = {
    enabled: true,
    stopped: false,
    stop() {
      this.stopped = true;
    },
  };
  const requests: MediaStreamConstraints[] = [];
  const getUserMedia = async (constraints: MediaStreamConstraints) => {
    requests.push(constraints);
    return {
      getAudioTracks: () => [track],
      getTracks: () => [track],
    } as unknown as MediaStream;
  };
  return { track, requests, manager: new LocalMediaManager(getUserMedia) };
}

describe('LocalMediaManager', () => {
  it('asks for echo cancellation, noise suppression and gain control', async () => {
    const { manager, requests } = fakeMedia();
    await manager.connect();
    expect(MIC_CONSTRAINTS).toEqual({
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
    });
    expect(requests).toEqual([{ audio: MIC_CONSTRAINTS, video: false }]);
  });

  it('mutes by disabling the track, before or after connecting', async () => {
    const { manager, track } = fakeMedia();
    manager.setClientOptions({ enableMic: false });
    await manager.connect();
    expect(track.enabled).toBe(false);
    expect(manager.isMicEnabled).toBe(false);
    manager.enableMic(true);
    expect(track.enabled).toBe(true);
    manager.enableMic(false);
    expect(track.enabled).toBe(false);
  });

  it('exposes the mic track and releases it on disconnect', async () => {
    const { manager, track } = fakeMedia();
    await manager.connect();
    expect(manager.tracks().local.audio).toBe(track);
    await manager.disconnect();
    expect(track.stopped).toBe(true);
    expect(manager.tracks().local.audio).toBeUndefined();
  });

  it('never offers camera or screen sharing', () => {
    const { manager } = fakeMedia();
    expect(manager.supportsScreenShare).toBe(false);
    expect(manager.isCamEnabled).toBe(false);
    expect(manager.mediaSupport).toMatchObject({
      cam: false,
      screenShare: false,
    });
  });

  it('captures the mic only once per connection', async () => {
    const { manager, requests } = fakeMedia();
    await manager.connect();
    await manager.connect();
    expect(requests).toHaveLength(1);
  });

  it('reports a refused mic and can try again', async () => {
    const errors: unknown[] = [];
    let refuse = true;
    const manager = new LocalMediaManager(async () => {
      if (refuse) throw new Error('Permission denied');
      return {
        getAudioTracks: () => [{ enabled: true }],
        getTracks: () => [],
      } as unknown as MediaStream;
    });
    manager.setClientOptions({
      callbacks: { onDeviceError: (error) => errors.push(error) },
    });
    await expect(manager.connect()).rejects.toThrow('Permission denied');
    expect(errors).toHaveLength(1);
    expect(manager.tracks().local.audio).toBeUndefined();
    refuse = false;
    await manager.connect();
    expect(manager.tracks().local.audio).toBeDefined();
  });

  it('keeps the first client options unless told to override', () => {
    const { manager } = fakeMedia();
    manager.setClientOptions({ enableMic: false });
    manager.setClientOptions({ enableMic: true });
    expect(manager.isMicEnabled).toBe(false);
    manager.setClientOptions({ enableMic: true }, true);
    expect(manager.isMicEnabled).toBe(true);
  });

  it('lists only audio inputs as mics and audio outputs as speakers', async () => {
    vi.stubGlobal('navigator', {
      mediaDevices: {
        enumerateDevices: async () => [
          { kind: 'audioinput', deviceId: 'mic' },
          { kind: 'videoinput', deviceId: 'cam' },
          { kind: 'audiooutput', deviceId: 'speaker' },
        ],
      },
    });
    try {
      const { manager } = fakeMedia();
      expect((await manager.getAllMics()).map((d) => d.deviceId)).toEqual([
        'mic',
      ]);
      expect((await manager.getAllSpeakers()).map((d) => d.deviceId)).toEqual([
        'speaker',
      ]);
      expect(await manager.getAllCams()).toEqual([]);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
