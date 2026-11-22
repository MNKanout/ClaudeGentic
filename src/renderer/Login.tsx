import type { AuthState, Provider } from '../shared/types';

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
        <h1 id="login-title">Voice Orchestrator</h1>
        <h2>Sign in with your subscription</h2>
        <p className="login-copy">
          Choose a provider to run coding agents using your own standalone
          subscription sign-in. Voice Orchestrator never uses paid API keys and
          never modifies your global Claude or Antigravity settings.
        </p>

        {auth.status === 'checking' && (
          <p className="muted" role="status" data-testid="auth-checking">
            Checking your{' '}
            {auth.provider ? PROVIDER_LABEL[auth.provider] : 'saved'} sign-in…
          </p>
        )}

        {auth.status === 'signing-in' && (
          <p
            className="login-status"
            role="status"
            data-testid="auth-signing-in"
          >
            Waiting for{' '}
            {auth.provider ? PROVIDER_LABEL[auth.provider] : 'provider'} sign-in
            in your browser…
          </p>
        )}

        {auth.error && (
          <p className="error" role="alert" data-testid="auth-error">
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
            <strong>Sign in with Claude</strong>
            <span>Claude Pro or Max subscription</span>
          </button>
          <button
            type="button"
            className="login-choice"
            disabled={busy}
            onClick={() => signIn('antigravity')}
            data-testid="sign-in-antigravity"
          >
            <strong>Sign in with Google (Antigravity)</strong>
            <span>Google AI subscription</span>
          </button>
        </div>
      </section>
    </main>
  );
}
