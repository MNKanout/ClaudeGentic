// A minimal media manager for Pipecat's SmallWebRTC transport: it captures the
// microphone with plain getUserMedia and nothing else.
//
// The transport's default (DailyMediaManager) creates a Daily call object,
// which loads code from Daily's servers; this app must stay local. Capturing
// the mic ourselves also lets us ask for Chromium's echo cancellation, noise
// suppression and gain control explicitly: the user listens on laptop
// speakers, and without echo cancellation the app would hear itself.

export const MIC_CONSTRAINTS: MediaTrackConstraints = {
  echoCancellation: true,
  noiseSuppression: true,
  autoGainControl: true,
};

type Callbacks = {
  onMicUpdated?: (mic: MediaDeviceInfo) => void;
  onAvailableMicsUpdated?: (mics: MediaDeviceInfo[]) => void;
  onDeviceError?: (error: unknown) => void;
};

export class LocalMediaManager {
  private stream?: MediaStream;
  private micEnabled = true;
  private callbacks: Callbacks = {};
  private options?: unknown;

  constructor(
    private getUserMedia: (
      constraints: MediaStreamConstraints,
    ) => Promise<MediaStream> = (constraints) =>
      navigator.mediaDevices.getUserMedia(constraints),
  ) {}

  // --- The interface the SmallWebRTC transport calls -----------------------

  setUserAudioCallback(): void {}

  setClientOptions(
    options: { callbacks?: Callbacks; enableMic?: boolean },
    override = false,
  ): void {
    if (this.options && !override) return;
    this.options = options;
    this.callbacks = options.callbacks ?? {};
    this.micEnabled = options.enableMic ?? true;
  }

  get supportsScreenShare(): boolean {
    return false;
  }

  get mediaSupport() {
    return { mic: true, cam: false, screenShare: false, botAudio: true };
  }

  async initialize(): Promise<void> {}

  // Called by the transport before it creates the peer connection.
  async connect(): Promise<void> {
    if (this.stream) return;
    try {
      this.stream = await this.getUserMedia({
        audio: MIC_CONSTRAINTS,
        video: false,
      });
    } catch (error) {
      this.callbacks.onDeviceError?.(error);
      throw error;
    }
    const track = this.micTrack();
    if (track) track.enabled = this.micEnabled;
  }

  async disconnect(): Promise<void> {
    for (const track of this.stream?.getTracks() ?? []) track.stop();
    this.stream = undefined;
  }

  tracks() {
    return { local: { audio: this.micTrack() } };
  }

  // Muting keeps the track (and the connection) but sends silence.
  enableMic(enable: boolean): void {
    this.micEnabled = enable;
    const track = this.micTrack();
    if (track) track.enabled = enable;
  }

  enableCam(): void {}
  async enableScreenShare(): Promise<void> {}

  get isMicEnabled(): boolean {
    return this.micEnabled;
  }
  get isCamEnabled(): boolean {
    return false;
  }
  get isSharingScreen(): boolean {
    return false;
  }

  async getAllMics(): Promise<MediaDeviceInfo[]> {
    return (await navigator.mediaDevices.enumerateDevices()).filter(
      (device) => device.kind === 'audioinput',
    );
  }
  async getAllCams(): Promise<MediaDeviceInfo[]> {
    return [];
  }
  async getAllSpeakers(): Promise<MediaDeviceInfo[]> {
    return (await navigator.mediaDevices.enumerateDevices()).filter(
      (device) => device.kind === 'audiooutput',
    );
  }
  async updateMic(): Promise<void> {}
  updateCam(): void {}
  updateSpeaker(): void {}
  get selectedMic() {
    return {};
  }
  get selectedCam() {
    return {};
  }
  get selectedSpeaker() {
    return {};
  }

  private micTrack(): MediaStreamTrack | undefined {
    return this.stream?.getAudioTracks()[0];
  }
}
