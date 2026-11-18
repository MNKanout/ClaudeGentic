import { describe, expect, it } from 'vitest';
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
});
