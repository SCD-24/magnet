import type { Api } from './api';
import type { AuthClient, StepUpState } from './auth';
import { ChatView } from './chat/ChatView';
import type { StreamFactory } from './stream';
import { useSession, type Session } from './useSession';

/** Injected dependencies of the app. */
export interface AppProps {
  auth: AuthClient;
  api: Api;
  stream: StreamFactory;
  newId: () => string;
  /** Shown on the sign-in prompt, e.g. after a failed redirect callback. */
  signInError?: string;
  /** Step-up state returned by a completed redirect callback. */
  resume?: StepUpState;
}

const NO_AGENTS =
  'You have no agents yet. Create one with pnpm --filter @magnet/agent-registry seed:agent.';

function SignedOut({ auth, signInError }: Pick<AppProps, 'auth' | 'signInError'>) {
  return (
    <div className="notice">
      {signInError && (
        <p className="notice-error" role="alert">
          {signInError}
        </p>
      )}
      <p>Sign in to talk to your agents</p>
      <button type="button" className="button button-primary" onClick={() => void auth.signIn()}>
        Sign in
      </button>
    </div>
  );
}

type BodyProps = AppProps & { session: Session; onUnauthorized: () => void };

function Ready({ session, auth, api, stream, newId, onUnauthorized, resume }: BodyProps) {
  if (session.agents.length === 0) return <p className="notice">{NO_AGENTS}</p>;
  return (
    <ChatView
      agents={session.agents}
      api={api}
      stream={stream}
      newId={newId}
      stepUp={auth.stepUp}
      onUnauthorized={onUnauthorized}
      resume={resume}
    />
  );
}

function Body(props: BodyProps) {
  const { session } = props;
  if (session.phase === 'loading') {
    return (
      <p className="notice" role="status">
        Loading…
      </p>
    );
  }
  if (session.phase === 'error') {
    return (
      <p className="notice notice-error" role="alert">
        {session.error}
      </p>
    );
  }
  if (session.phase === 'signedOut') {
    return <SignedOut auth={props.auth} signInError={props.signInError} />;
  }
  return <Ready {...props} />;
}

/**
 * Agent console: orchestrates auth state and renders sign-in, empty or chat views.
 * @param props - injected auth, api, stream and id generator.
 * @returns the console.
 */
export function App(props: AppProps) {
  const { expire, ...session } = useSession(props.auth, props.api);
  return (
    <main className="app">
      <header className="app-header">
        <h1>Magnet Agent Console</h1>
        {session.phase === 'ready' && (
          <button type="button" className="button" onClick={() => void props.auth.signOut()}>
            Sign out
          </button>
        )}
      </header>
      <Body {...props} session={session} onUnauthorized={expire} />
    </main>
  );
}
