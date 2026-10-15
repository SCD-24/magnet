import { useState } from 'react';
import type { Api } from './api';
import type { AuthClient, StepUpState } from './auth';
import { ChatView } from './chat/ChatView';
import { rememberPendingApproval, useDeepLink, type DeepLink } from './deepLink';
import { ChannelsSettings } from './settings/ChannelsSettings';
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
      <button
        type="button"
        className="button button-primary"
        onClick={() => {
          rememberPendingApproval();
          void auth.signIn();
        }}
      >
        Sign in
      </button>
    </div>
  );
}

type View = 'chat' | 'settings';

type BodyProps = AppProps & {
  session: Session;
  onUnauthorized: () => void;
  view: View;
  deepLink: DeepLink;
};

function Status({ text }: { text: string }) {
  return (
    <p className="notice" role="status">
      {text}
    </p>
  );
}

function Chat(props: BodyProps) {
  const { session, auth, api, stream, newId, onUnauthorized, resume, deepLink } = props;
  if (session.agents.length === 0) return <p className="notice">{NO_AGENTS}</p>;
  if (deepLink.phase === 'loading') return <Status text="Opening approval…" />;
  return (
    <>
      {deepLink.notice && <Status text={deepLink.notice} />}
      <ChatView
        agents={session.agents}
        api={api}
        stream={stream}
        newId={newId}
        stepUp={auth.stepUp}
        onUnauthorized={onUnauthorized}
        resume={resume?.returnTo === undefined ? resume : undefined}
        focus={deepLink.target}
      />
    </>
  );
}

function Ready(props: BodyProps) {
  const { session, auth, api, onUnauthorized, resume, view } = props;
  return (
    <>
      <div className="view" hidden={view !== 'chat'}>
        <Chat {...props} />
      </div>
      {view === 'settings' && (
        <div className="view">
          <ChannelsSettings
            api={api}
            agents={session.agents}
            stepUp={auth.stepUp}
            onUnauthorized={onUnauthorized}
            linkCode={resume?.linkCode}
          />
        </div>
      )}
    </>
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

interface ActionsProps {
  auth: AuthClient;
  view: View;
  onView: (view: View) => void;
}

function HeaderActions({ auth, view, onView }: ActionsProps) {
  const toSettings = view === 'chat';
  return (
    <div className="app-actions">
      <button
        type="button"
        className="button"
        onClick={() => onView(toSettings ? 'settings' : 'chat')}
      >
        {toSettings ? 'Settings' : 'Back to chat'}
      </button>
      <button type="button" className="button" onClick={() => void auth.signOut()}>
        Sign out
      </button>
    </div>
  );
}

/**
 * Agent console: orchestrates auth state and renders sign-in, empty or chat views.
 * @param props - injected auth, api, stream and id generator.
 * @returns the console.
 */
export function App(props: AppProps) {
  const { expire, ...session } = useSession(props.auth, props.api);
  const [view, setView] = useState<View>(props.resume?.returnTo ?? 'chat');
  const deepLink = useDeepLink(props.api, session.phase === 'ready', expire);
  return (
    <main className="app">
      <header className="app-header">
        <h1>Magnet Agent Console</h1>
        {session.phase === 'ready' && (
          <HeaderActions auth={props.auth} view={view} onView={setView} />
        )}
      </header>
      <Body {...props} session={session} onUnauthorized={expire} view={view} deepLink={deepLink} />
    </main>
  );
}
