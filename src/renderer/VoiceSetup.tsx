import type { VoiceSetupState } from '../shared/types';
import { BrandMark } from './icons';

// Below this much free space the download is warned about (it still works).
const LOW_DISK_BYTES = 5e9;

// Decimal units, as the Mac's own Finder shows sizes.
export function formatBytes(bytes: number): string {
  return bytes >= 1e9
    ? `${(bytes / 1e9).toFixed(1)} GB`
    : `${Math.round(bytes / 1e6)} MB`;
}

// Disk space the Python packages take, on top of the models.
const PACKAGES_BYTES = 1.3e9;
// What the screen assumes before it knows the engine's size (Parakeet).
const DEFAULT_MODELS_BYTES = 2_850_786_604;

// How far the model download is, in whole percent.
export function setupPercent(state: VoiceSetupState): number | undefined {
  if (state.step !== 'models' || !state.total || state.bytes === undefined)
    return undefined;
  return Math.min(100, Math.floor((state.bytes / state.total) * 100));
}

// The first-run question about the voice models, and the download that
// follows. Looks like the sign-in screen, which it follows.
export function VoiceSetup({
  setup,
  blendedBar = false,
}: {
  setup: VoiceSetupState;
  // The window has no title bar of its own (a Mac): the space around the
  // card moves the window instead.
  blendedBar?: boolean;
}) {
  const running = setup.status === 'running';
  const failed = setup.status === 'error';
  const percent = setupPercent(setup);
  const models = setup.total ?? DEFAULT_MODELS_BYTES;
  const wholeGb = `${Math.round((models + PACKAGES_BYTES) / 1e9)} GB`;
  const lowDisk =
    setup.freeBytes !== undefined && setup.freeBytes < LOW_DISK_BYTES;

  return (
    <main
      className={`login-screen${blendedBar ? ' blended-bar' : ''}`}
      data-testid="voice-setup"
    >
      <section className="login-card" aria-labelledby="voice-setup-title">
        <div className="login-brand">
          <span className="login-mark" aria-hidden="true">
            <BrandMark size={22} />
          </span>
          <span className="login-eyebrow">ClaudeGentic</span>
        </div>
        <h1 id="voice-setup-title">Set up voice</h1>
        <p className="login-copy">
          ClaudeGentic turns speech into text and reads replies aloud on this
          Mac, so your voice never leaves it. That needs speech models and a
          small Python environment:{' '}
          {`about ${wholeGb} of disk space (${formatBytes(models)} of models and ${formatBytes(PACKAGES_BYTES)} of voice packages), downloaded once.`}
        </p>
        <p className="login-copy">
          Without them, voice mode isn't available. You can still type, and set
          up voice later in Settings.
        </p>

        {!running && setup.freeBytes !== undefined && (
          <p
            className={`login-callout ${lowDisk ? 'voice-setup-low' : 'muted'}`}
            role="status"
            data-testid="voice-setup-space"
          >
            {lowDisk
              ? `Only ${formatBytes(setup.freeBytes)} of disk space is free. The download needs about ${wholeGb}, so it may not fit.`
              : `${formatBytes(setup.freeBytes)} of disk space is free on this Mac.`}
          </p>
        )}

        {running && (
          <div
            className="login-callout login-status"
            role="status"
            data-testid="voice-setup-progress"
          >
            <span>{setup.text}</span>
            <div
              className={`voice-setup-bar${percent === undefined ? ' indeterminate' : ''}`}
              role="progressbar"
              aria-label={setup.text}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={percent}
            >
              <div
                className="voice-setup-fill"
                style={
                  percent === undefined ? undefined : { width: `${percent}%` }
                }
              />
            </div>
            {percent !== undefined && (
              <span className="voice-setup-bytes">
                {formatBytes(setup.bytes ?? 0)} of{' '}
                {formatBytes(setup.total ?? 0)} ({percent}%)
              </span>
            )}
          </div>
        )}

        {failed && (
          <p
            className="login-callout error"
            role="alert"
            data-testid="voice-setup-error"
          >
            {setup.text}
          </p>
        )}

        <div className="voice-setup-actions">
          {running ? (
            <button
              type="button"
              className="secondary-button"
              onClick={() => void window.api.cancelVoiceSetup()}
              data-testid="voice-setup-cancel"
            >
              Cancel
            </button>
          ) : (
            <>
              <button
                type="button"
                className="voice-setup-primary"
                onClick={() => void window.api.startVoiceSetup()}
                data-testid={
                  failed ? 'voice-setup-retry' : 'voice-setup-download'
                }
              >
                {failed ? 'Retry' : 'Download'}
              </button>
              <button
                type="button"
                className="secondary-button"
                onClick={() => void window.api.declineVoiceSetup()}
                data-testid="voice-setup-later"
              >
                Not now
              </button>
            </>
          )}
        </div>
      </section>
    </main>
  );
}
