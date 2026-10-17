import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { ulid } from 'ulid';
import './theme.css';
import './app.css';
import './settings.css';
import './account.css';
import './modelBadge.css';
import './agentPanel.css';
import './chatStates.css';
import './welcome.css';
import './railMenu.css';
import './railDrawer.css';
import './iconRail.css';
import './newAgent.css';
import './workingFor.css';
import './files.css';
import './rooms.css';
import { App } from './App';
import { CALLBACK_PATH, createAuth, type AuthClient, type StepUpState } from './auth';
import { createApi } from './api';
import { getEnv, type Env } from './env';
import { sharedFilesApi } from './sharedFilesApi';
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

interface CallbackResult {
  signInError?: string;
  resume?: StepUpState;
}

/** Completes a pending OIDC callback; returns a user-facing error or the step-up state. */
async function handleCallback(auth: AuthClient): Promise<CallbackResult> {
  if (window.location.pathname !== CALLBACK_PATH) return {};
  const result: CallbackResult = {};
  await auth
    .completeSignIn()
    .then((state) => (result.resume = state))
    .catch(() => (result.signInError = SIGN_IN_FAILED));
  window.history.replaceState({}, '', '/');
  return result;
}

async function bootstrap(container: HTMLElement): Promise<void> {
  const env = getEnv();
  const auth = createAuth({
    issuer: env.oidcIssuer,
    clientId: env.oidcClientId,
    origin: window.location.origin,
  });
  const { signInError, resume } = await handleCallback(auth);
  const { platformApiUrl: apiUrl, eventIngestionUrl: ingestionUrl } = env;
  const api = createApi({ apiUrl, ingestionUrl, getToken: auth.getToken });
  const sharedFiles = sharedFilesApi({ apiUrl, ingestionUrl, getToken: auth.getToken });
  createRoot(container).render(
    <StrictMode>
      <App
        auth={auth}
        api={api}
        sharedFiles={sharedFiles}
        stream={streamFor(env, auth)}
        newId={ulid}
        signInError={signInError}
        resume={resume}
      />
    </StrictMode>,
  );
}

const container = document.getElementById('root');
if (container) void bootstrap(container);
