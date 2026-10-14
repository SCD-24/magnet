import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { ulid } from 'ulid';
import './theme.css';
import './app.css';
import { App } from './App';
import { CALLBACK_PATH, createAuth, type AuthClient } from './auth';
import { createApi } from './api';
import { getEnv, type Env } from './env';
import { openStream, type StreamFactory } from './stream';

const SIGN_IN_FAILED = 'Sign-in failed. Try again.';

function streamFor(env: Env, auth: AuthClient): StreamFactory {
  return (handlers) =>
    openStream({
      url: `${env.platformWsUrl}/v1/stream`,
      getToken: auth.getToken,
      onTokenChange: (cb) => auth.onChange((token) => token && cb()),
      ...handlers,
    });
}

/** Completes a pending OIDC callback; returns a user-facing error when it failed. */
async function handleCallback(auth: AuthClient): Promise<string | undefined> {
  if (window.location.pathname !== CALLBACK_PATH) return undefined;
  let signInError: string | undefined;
  await auth.completeSignIn().catch(() => (signInError = SIGN_IN_FAILED));
  window.history.replaceState({}, '', '/');
  return signInError;
}

async function bootstrap(container: HTMLElement): Promise<void> {
  const env = getEnv();
  const auth = createAuth({
    issuer: env.oidcIssuer,
    clientId: env.oidcClientId,
    origin: window.location.origin,
  });
  const signInError = await handleCallback(auth);
  const { platformApiUrl: apiUrl, eventIngestionUrl: ingestionUrl } = env;
  const api = createApi({ apiUrl, ingestionUrl, getToken: auth.getToken });
  createRoot(container).render(
    <StrictMode>
      <App
        auth={auth}
        api={api}
        stream={streamFor(env, auth)}
        newId={ulid}
        signInError={signInError}
      />
    </StrictMode>,
  );
}

const container = document.getElementById('root');
if (container) void bootstrap(container);
