import { useEffect, useRef, useState, type ReactNode } from 'react';
import { AccountMenu } from './account/AccountMenu';
import { SettingsModal } from './account/SettingsModal';
import type { Api } from './api';
import type { AuthClient, StepUpState } from './auth';
import { ChatView } from './chat/ChatView';
import { Wordmark } from './chat/Wordmark';
import { rememberPendingApproval, useDeepLink, type DeepLink } from './deepLink';
import { ChannelsSettings } from './settings/ChannelsSettings';
import type { StreamFactory } from './stream';
import { useSession, type Session, type SessionControl } from './useSession';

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

type BodyProps = AppProps & {
  session: Session;
  onUnauthorized: () => void;
  onAgentChanged: SessionControl['applyAgent'];
  settingsOpen: boolean;
  onSettingsOpen: (open: boolean) => void;
  refreshing: boolean;
  onOpenSettings: () => void;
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
  const { session, auth, deepLink } = props;
  const menu = (
    <AccountMenu
      username={session.username}
      onSettings={props.onOpenSettings}
      onSignOut={() => void auth.signOut()}
    />
  );
  if (session.agents.length === 0) {
    return (
      <>
        <p className="notice">{NO_AGENTS}</p>
        <div className="account-fallback">{menu}</div>
      </>
    );
  }
  if (deepLink.phase === 'loading') return <Status text="Opening approval…" />;
  return <ChatReady {...props} menu={menu} />;
}

function ChatReady(props: BodyProps & { menu: ReactNode }) {
  const { session, auth, api, stream, newId, onUnauthorized, resume, deepLink, menu } = props;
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
        railFooter={menu}
      />
    </>
  );
}

function Ready(props: BodyProps) {
  const { settingsOpen, onSettingsOpen } = props;
  return (
    <>
      <div className="view">
        <Chat {...props} />
      </div>
      {settingsOpen && (
        <SettingsModal onClose={() => onSettingsOpen(false)}>
          <SettingsBody {...props} />
        </SettingsModal>
      )}
    </>
  );
}

function SettingsBody(props: BodyProps) {
  const { session, auth, api, onUnauthorized, onAgentChanged, resume, refreshing } = props;
  if (refreshing) return <Status text="Refreshing your agents…" />;
  return (
    <ChannelsSettings
      api={api}
      agents={session.agents}
      stepUp={auth.stepUp}
      onUnauthorized={onUnauthorized}
      linkCode={resume?.linkCode}
      onAgentChanged={onAgentChanged}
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
 * Settings modal state. User-opened settings refetch the agents first; the initial open from a
 * redirect resume does not.
 * @param resume - step-up state returned by a redirect callback.
 * @param refresh - reloads the session's agents in the background.
 * @returns open/refreshing flags and the open/close handlers.
 */
function useSettings(resume: StepUpState | undefined, refresh: () => Promise<void>) {
  const [settingsOpen, setSettingsOpen] = useState(resume?.returnTo === 'settings');
  const [refreshing, setRefreshing] = useState(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const latest = useRef(0);
  const openSettings = (): void => {
    const id = ++latest.current;
    setRefreshing(true);
    setSettingsOpen(true);
    void refresh().finally(() => {
      if (mounted.current && id === latest.current) setRefreshing(false);
    });
  };
  return { settingsOpen, setSettingsOpen, refreshing, openSettings };
}

/**
 * Agent console: orchestrates auth state and renders sign-in, empty or chat views.
 * @param props - injected auth, api, stream and id generator.
 * @returns the console.
 */
export function App(props: AppProps) {
  const { expire, applyAgent, refresh, ...session } = useSession(props.auth, props.api);
  const settings = useSettings(props.resume, refresh);
  const deepLink = useDeepLink(props.api, session.phase === 'ready', expire);
  return (
    <main className="app">
      <header className="app-header">
        <h1 className="app-title">
          <Wordmark />
        </h1>
      </header>
      <Body
        {...props}
        session={session}
        onUnauthorized={expire}
        onAgentChanged={applyAgent}
        settingsOpen={settings.settingsOpen}
        onSettingsOpen={settings.setSettingsOpen}
        refreshing={settings.refreshing}
        onOpenSettings={settings.openSettings}
        deepLink={deepLink}
      />
    </main>
  );
}
