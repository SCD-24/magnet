import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { ulid } from 'ulid';
import './theme.css';
import './app.css';
import './settings.css';
import './admin/feedback.css';
import './account.css';
import './modelBadge.css';
import './agentPanel.css';
import './overview.css';
import './chatStates.css';
import './welcome.css';
import './teammateNudge.css';
import './railMenu.css';
import './railDrawer.css';
import './chat/agentMark.css';
import './chat/quickSwitcher.css';
import './iconRail.css';
import './newAgent.css';
import './workingFor.css';
import './pending.css';
import './files.css';
import './system.css';
import './agentsPage.css';
import './settingsPage.css';
import './settingsShell.css';
import './tools.css';
import './rooms.css';
import './routines.css';
import './routineDialog.css';
import './computer.css';
import './chat/markdown.css';
import './chat/attachments.css';
import './gate.css';
import './development.css';
import './plans.css';
import './knowledge/pins.css';
import './version/version.css';
import './chat/awayNotice.css';
import './license/license.css';
import './chat/commands/commandNotice.css';
import './chat/threadExtras.css';
import { App } from './App';
import { ErrorBoundary } from './states/ErrorBoundary';
import {
  CALLBACK_PATH,
  createAuth,
  type AuthClient,
  type RenewableAuth,
  type StepUpState,
} from './auth';
import { createApi } from './api';
import { getEnv, type Env } from './env';
import { setWebBuild } from './version/skewState';
import { computerApi, sharedComputerApi } from './computerApi';
import { sharedFilesApi } from './sharedFilesApi';
import { agentTemplatesApi } from './agentsPage/agentTemplatesApi';
import { systemApi } from './system/systemApi';
import { adminApi } from './admin/adminApi';
import { skillsApi } from './skills/skillsApi';
import { brainApi } from './brain/brainApi';
import { toolsApi } from './tools/toolsApi';
import { connectionsApi } from './connections/connectionsApi';
import { preferencesApi } from './theme/preferencesApi';
import { reviewApi } from './review/reviewApi';
import { developmentApi } from './development/developmentApi';
import { accountErasureApi } from './accountErasureApi';
import { openStream, type StreamFactory } from './stream';

const SIGN_IN_FAILED = 'Sign-in failed. Try again.';

function streamFor(env: Env, auth: RenewableAuth): StreamFactory {
  return (handlers) =>
    openStream({
      url: `${env.platformWsUrl}/v1/stream`,
      getToken: auth.getToken,
      onTokenChange: (cb) => auth.onChange((token) => token && cb()),
      renew: () => auth.renew(),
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

/** The Computer tab's clients and its stream address. */
function computerAccess(env: Env, auth: RenewableAuth) {
  const { platformApiUrl: apiUrl, eventIngestionUrl: ingestionUrl } = env;
  const { getToken } = auth;
  const renew = () => auth.renew();
  const base = { apiUrl, ingestionUrl, getToken, renew };
  return {
    api: computerApi(base),
    shared: sharedComputerApi(base),
    streamUrl: `${env.platformWsUrl}/v1/computer/stream`,
    getToken,
    renew,
  };
}

/** Builds the HTTP clients the app talks to, plus the Computer tab's stream address. */
function services(env: Env, auth: RenewableAuth) {
  const { platformApiUrl: apiUrl, eventIngestionUrl: ingestionUrl } = env;
  const base = { apiUrl, ingestionUrl, getToken: auth.getToken, renew: () => auth.renew() };
  return {
    api: createApi(base),
    sharedFiles: sharedFilesApi(base),
    system: systemApi(base),
    admin: adminApi(base),
    agentTemplates: agentTemplatesApi(base),
    skills: skillsApi(base),
    brain: brainApi(base),
    tools: toolsApi(base),
    connections: connectionsApi(base),
    review: reviewApi(base),
    preferences: preferencesApi(base),
    development: developmentApi(base),
    computer: computerAccess(env, auth),
    accountErasure: accountErasureApi(base),
  };
}

async function bootstrap(container: HTMLElement): Promise<void> {
  const env = getEnv();
  setWebBuild({ version: env.appVersion, builtAt: env.appBuiltAt });
  const auth = createAuth({
    issuer: env.oidcIssuer,
    clientId: env.oidcClientId,
    origin: window.location.origin,
  });
  const { signInError, resume } = await handleCallback(auth);
  const { computer, ...clients } = services(env, auth);
  const appProps = {
    ...{ auth, ...clients, computer, signInError, resume },
    ...{ toolRequestUrl: env.toolRequestUrl, stream: streamFor(env, auth), newId: ulid },
  };
  createRoot(container).render(
    <StrictMode>
      <ErrorBoundary>
        <App {...appProps} />
      </ErrorBoundary>
    </StrictMode>,
  );
}

const container = document.getElementById('root');
if (container) void bootstrap(container);
