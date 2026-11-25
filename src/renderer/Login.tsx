import type { AuthState } from '../shared/types';
import { SparkleIcon, WaveformIcon } from './icons';

export function Login({
  auth,
  blendedBar = false,
}: {
  auth: AuthState;
  // The window has no title bar of its own (a Mac): the space around the
  // card moves the window instead.
  blendedBar?: boolean;
}) {
  const busy = auth.status === 'checking' || auth.status === 'signing-in';

  return (
    <main
      className={`login-screen${blendedBar ? ' blended-bar' : ''}`}
      data-testid="login-screen"
    >
      <section className="login-card" aria-labelledby="login-title">
        <div className="login-brand">
          <span className="login-mark" aria-hidden="true">
            <WaveformIcon size={20} />
          </span>
          <span className="login-eyebrow">Voice Orchestrator</span>
        </div>
        <h1 id="login-title">Sign in with your Claude subscription</h1>
        <p className="login-copy">
          Voice Orchestrator runs coding agents with its own Claude sign-in. It
          never uses paid API keys and never changes your global Claude login.
        </p>

        {auth.status === 'checking' && (
          <p
            className="login-callout muted"
            role="status"
            data-testid="auth-checking"
          >
            Checking your Claude sign-in…
          </p>
        )}

        {auth.status === 'signing-in' && (
          <p
            className="login-callout login-status"
            role="status"
            data-testid="auth-signing-in"
          >
            Waiting for Claude sign-in in your browser…
          </p>
        )}

        {auth.error && (
          <p
            className="login-callout error"
            role="alert"
            data-testid="auth-error"
          >
            {auth.error}
          </p>
        )}

        <div className="login-actions">
          <button
            type="button"
            className="login-choice"
            disabled={busy}
            onClick={() => void window.api.signIn()}
            data-testid="sign-in-claude"
          >
            <span className="login-choice-icon" aria-hidden="true">
              <SparkleIcon size={16} />
            </span>
            <span className="login-choice-text">
              <strong>Sign in with Claude</strong>
              <span>Claude Pro or Max subscription</span>
            </span>
          </button>
        </div>
      </section>
    </main>
  );
}
