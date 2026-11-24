import type { AuthState, Provider } from '../shared/types';
import { SparkleIcon, WaveformIcon } from './icons';

const PROVIDER_LABEL: Record<Provider, string> = {
  claude: 'Claude',
  antigravity: 'Google (Antigravity)',
};

export function Login({ auth }: { auth: AuthState }) {
  const busy = auth.status === 'checking' || auth.status === 'signing-in';
  const signIn = (provider: Provider) => {
    void window.api.signIn(provider);
  };

  return (
    <main className="login-screen" data-testid="login-screen">
      <section className="login-card" aria-labelledby="login-title">
        <div className="login-brand">
          <span className="login-mark" aria-hidden="true">
            <WaveformIcon size={20} />
          </span>
          <span className="login-eyebrow">Voice Orchestrator</span>
        </div>
        <h1 id="login-title">Sign in with your subscription</h1>
        <p className="login-copy">
          Choose a provider to run coding agents using your own standalone
          subscription sign-in. Voice Orchestrator never uses paid API keys and
          never modifies your global Claude or Antigravity settings.
        </p>

        {auth.status === 'checking' && (
          <p
            className="login-callout muted"
            role="status"
            data-testid="auth-checking"
          >
            Checking your{' '}
            {auth.provider ? PROVIDER_LABEL[auth.provider] : 'saved'} sign-in…
          </p>
        )}

        {auth.status === 'signing-in' && (
          <p
            className="login-callout login-status"
            role="status"
            data-testid="auth-signing-in"
          >
            Waiting for{' '}
            {auth.provider ? PROVIDER_LABEL[auth.provider] : 'provider'} sign-in
            in your browser…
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
            onClick={() => signIn('claude')}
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
          <button
            type="button"
            className="login-choice"
            disabled={busy}
            onClick={() => signIn('antigravity')}
            data-testid="sign-in-antigravity"
          >
            <span className="login-choice-icon" aria-hidden="true">
              <WaveformIcon size={16} />
            </span>
            <span className="login-choice-text">
              <strong>Sign in with Google (Antigravity)</strong>
              <span>Google AI subscription</span>
            </span>
          </button>
        </div>
      </section>
    </main>
  );
}
