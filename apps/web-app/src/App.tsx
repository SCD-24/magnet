import { useEffect, useRef, useState, type ReactNode } from 'react';
import { AccountMenu } from './account/AccountMenu';
import { NewAgentModal } from './agents/NewAgentModal';
import { useNewAgent, type NewAgentControl } from './agents/useNewAgent';
import { SettingsModal } from './account/SettingsModal';
import { useSettingsShortcut } from './account/useSettingsShortcut';
import type { Api } from './api';
import type { AuthClient, StepUpState } from './auth';
import { ChatShell } from './chat/ChatShell';
import { ChatView } from './chat/ChatView';
import { useDeepLink, type DeepLink } from './deepLink';
import { SharedFilesView } from './files/SharedFilesView';
import { useSharedRoute, type SharedRoute } from './files/useSharedRoute';
import type { ComputerAccess } from './computerApi';
import type { SharedFilesApi } from './sharedFilesApi';
import { ChannelsSettings } from './settings/ChannelsSettings';
import { WelcomePanel } from './onboarding/WelcomePanel';
import { SignedOut } from './SignedOut';
import {
  clearSettingsLink,
  forgetPendingSettings,
  readSettingsLink,
  showSettingsLink,
  type SettingsTarget,
} from './settingsLink';
import type { StreamFactory } from './stream';
import { useSession, type Session, type SessionControl } from './useSession';

/** Injected dependencies of the app. */
export interface AppProps {
  auth: AuthClient;
  api: Api;
  stream: StreamFactory;
  /** Shared files client; without it the Shared files view is not offered. */
  sharedFiles?: SharedFilesApi;
  /** Computer client and stream for the Computer tab of the agent panel. */
  computer?: ComputerAccess;
  newId: () => string;
  /** Shown on the sign-in prompt, e.g. after a failed redirect callback. */
  signInError?: string;
  /** Step-up state returned by a completed redirect callback. */
  resume?: StepUpState;
}

type BodyProps = AppProps & {
  session: Session;
  onUnauthorized: () => void;
  onProvidersChanged: (ready?: boolean) => void;
  onAgentChanged: SessionControl['applyAgent'];
  settingsOpen: boolean;
  onSettingsOpen: (open: boolean) => void;
  refreshing: boolean;
  onOpenSettings: () => void;
  newAgent: NewAgentControl;
  deepLink: DeepLink;
  sharedRoute: SharedRoute;
  onRetry: () => void;
  onBootstrap: () => Promise<void>;
  settingsTarget?: SettingsTarget;
};

function Status({ text }: { text: string }) {
  return (
    <p className="notice" role="status">
      {text}
    </p>
  );
}

function ConnectNotice({ onConnect }: { onConnect: () => void }) {
  return (
    <div className="notice">
      <p>Connect a model provider to start using your agents.</p>
      <button type="button" className="button button-primary" onClick={onConnect}>
        Connect a model provider
      </button>
    </div>
  );
}

function WithMenu({ children, menu }: { children: ReactNode; menu: ReactNode }) {
  return (
    <>
      {children}
      <div className="account-fallback">{menu}</div>
    </>
  );
}

function GatedNotice({ menu, onConnect }: { menu: ReactNode; onConnect: () => void }) {
  return (
    <WithMenu menu={menu}>
      <ConnectNotice onConnect={onConnect} />
    </WithMenu>
  );
}

function Chat(props: BodyProps) {
  const { session, auth } = props;
  const menu = (
    <AccountMenu
      username={session.username}
      onSettings={props.onOpenSettings}
      onSignOut={() => void auth.signOut()}
    />
  );
  return <ChatGate {...props} menu={menu} />;
}

/** True once the welcome panel has been shown, so the first agent's composer can take focus. */
function useWelcomed(show: boolean): boolean {
  const [welcomed, setWelcomed] = useState(false);
  useEffect(() => {
    if (show) setWelcomed(true);
  }, [show]);
  return welcomed;
}

/** True when the automatic first-agent setup ran and failed. */
function setupFailed(session: Session): boolean {
  return session.agentBootstrap === 'failed' || session.agentBootstrap === 'unavailable';
}

function EmptyGate(props: BodyProps & { menu: ReactNode }) {
  return (
    <WithMenu menu={props.menu}>
      <WelcomePanel
        onCreate={props.newAgent.show}
        setupFailed={setupFailed(props.session)}
        onRetry={props.onBootstrap}
      />
    </WithMenu>
  );
}

function ChatGate(props: BodyProps & { menu: ReactNode }) {
  const { session, deepLink, menu, onOpenSettings } = props;
  const gated = session.modelProvidersReady === false;
  const notice = <GatedNotice menu={menu} onConnect={onOpenSettings} />;
  const empty = session.agents.length === 0;
  const welcomed = useWelcomed(empty && !gated);
  if (empty) return gated ? notice : <EmptyGate {...props} />;
  if (deepLink.phase === 'loading') return gated ? notice : <Status text="Opening approval…" />;
  return (
    <>
      {gated && notice}
      {!gated && deepLink.notice && <Status text={deepLink.notice} />}
      <div data-testid="chat-pane" style={{ display: gated ? 'none' : 'contents' }}>
        <ChatPane {...props} focusComposer={welcomed || session.firstAgentId !== null} />
      </div>
    </>
  );
}

function ChatPane(props: BodyProps & { menu: ReactNode; focusComposer: boolean }) {
  const { session, auth, api, stream, newId, onUnauthorized, resume, deepLink, menu } = props;
  return (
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
      onOpenSettings={props.onOpenSettings}
      onOpenSharedFiles={props.sharedFiles ? props.sharedRoute.show : undefined}
      computer={props.computer}
      onAgentChanged={props.onAgentChanged}
      focusComposer={props.focusComposer}
      greetAgentId={session.firstAgentId ?? undefined}
      storageScope={session.username}
      onNewAgent={props.newAgent.show}
      openAgent={props.newAgent.openAgent}
    />
  );
}

function SharedView(props: BodyProps & { sharedApi: SharedFilesApi }) {
  return (
    <div className="view">
      <SharedFilesView
        api={props.sharedApi}
        agents={props.session.agents}
        stream={props.stream}
        onUnauthorized={props.onUnauthorized}
        onBack={props.sharedRoute.hide}
      />
    </div>
  );
}

function Overlays(props: BodyProps) {
  const { settingsOpen, onSettingsOpen, newAgent, session } = props;
  return (
    <>
      {newAgent.open && (
        <NewAgentModal
          api={props.api}
          agents={session.agents}
          onUnauthorized={props.onUnauthorized}
          onClose={newAgent.hide}
          onCreated={newAgent.created}
        />
      )}
      {settingsOpen && (
        <SettingsModal title="Settings" onClose={() => onSettingsOpen(false)}>
          <SettingsBody {...props} />
        </SettingsModal>
      )}
    </>
  );
}

function Ready(props: BodyProps) {
  const sharedApi = props.sharedRoute.open ? props.sharedFiles : undefined;
  return (
    <>
      <div className="view" hidden={sharedApi !== undefined}>
        <Chat {...props} />
      </div>
      {sharedApi && <SharedView {...props} sharedApi={sharedApi} />}
      <Overlays {...props} />
    </>
  );
}

function SettingsBody(props: BodyProps) {
  const { auth, api, onUnauthorized, onProvidersChanged } = props;
  const { resume, refreshing } = props;
  if (refreshing) return <Status text="Refreshing your agents…" />;
  return (
    <ChannelsSettings
      api={api}
      stepUp={auth.stepUp}
      onUnauthorized={onUnauthorized}
      linkCode={resume?.linkCode}
      onProvidersChanged={onProvidersChanged}
      target={props.settingsTarget}
    />
  );
}

function Body(props: BodyProps) {
  const { session } = props;
  if (session.phase === 'loading') return <ChatShell mode="loading" />;
  if (session.phase === 'error') {
    const message = session.error ?? 'Could not load your agents.';
    return <ChatShell mode="error" message={message} onRetry={props.onRetry} />;
  }
  if (session.phase === 'signedOut') {
    return (
      <SignedOut
        auth={props.auth}
        signInError={props.signInError}
        reason={session.signedOutReason}
      />
    );
  }
  return <Ready {...props} />;
}

/**
 * Deep-link target of `/settings#<id>`, read once. The value kept across sign-in is dropped once
 * the session is ready.
 * @param ready - true once the user is signed in.
 * @returns the target and a function that forgets it.
 */
function useSettingsTarget(ready: boolean) {
  const [target, setTarget] = useState(readSettingsLink);
  useEffect(() => {
    if (!ready) return;
    forgetPendingSettings();
    if (target) showSettingsLink(target);
  }, [ready, target]);
  return { target, forget: () => setTarget(undefined) };
}

function useSettingsOpen(resume: StepUpState | undefined, ready: boolean) {
  const link = useSettingsTarget(ready);
  const [settingsOpen, setOpen] = useState(
    () => resume?.returnTo === 'settings' || link.target !== undefined,
  );
  const setSettingsOpen = (open: boolean): void => {
    if (!open) {
      clearSettingsLink();
      link.forget();
    }
    setOpen(open);
  };
  return { settingsOpen, setSettingsOpen, target: link.target };
}

/**
 * Settings modal state. User-opened settings refetch the agents first; the initial open from a
 * redirect resume or a settings deep link does not.
 * @param resume - step-up state returned by a redirect callback.
 * @param refresh - reloads the session's agents in the background.
 * @param ready - true once the user is signed in.
 * @returns open/refreshing flags, the deep-link target and the open/close handlers.
 */
function useSettings(
  resume: StepUpState | undefined,
  refresh: () => Promise<void>,
  ready: boolean,
) {
  const { settingsOpen, setSettingsOpen, target } = useSettingsOpen(resume, ready);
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
  return { settingsOpen, setSettingsOpen, refreshing, openSettings, target };
}

/**
 * Settings state plus the Cmd/Ctrl+, shortcut, which reuses the account menu's open handler.
 * @param resume - step-up state returned by a redirect callback.
 * @param refresh - reloads the session's agents in the background.
 * @param enabled - whether the shortcut is active (signed in).
 * @returns the settings state from {@link useSettings}.
 */
function useSettingsWithShortcut(
  resume: StepUpState | undefined,
  refresh: () => Promise<void>,
  enabled: boolean,
) {
  const settings = useSettings(resume, refresh, enabled);
  useSettingsShortcut({
    enabled,
    open: settings.settingsOpen,
    onOpen: settings.openSettings,
  });
  return settings;
}

/**
 * Maps the settings state onto the body's settings props.
 * @param settings - state from {@link useSettingsWithShortcut}.
 * @returns the settings-related Body props.
 */
function settingsProps(settings: ReturnType<typeof useSettingsWithShortcut>) {
  return {
    settingsOpen: settings.settingsOpen,
    onSettingsOpen: settings.setSettingsOpen,
    refreshing: settings.refreshing,
    onOpenSettings: settings.openSettings,
    settingsTarget: settings.target,
  };
}

/**
 * Agent console: orchestrates auth state and renders sign-in, empty or chat views.
 * @param props - injected auth, api, stream and id generator.
 * @returns the console.
 */
export function App(props: AppProps) {
  const control = useSession(props.auth, props.api);
  const { expire, refreshProviders, applyAgent, refresh, retry, bootstrap, ...session } = control;
  const settings = useSettingsWithShortcut(props.resume, refresh, session.phase === 'ready');
  const newAgent = useNewAgent(control, settings.settingsOpen);
  const deepLink = useDeepLink(props.api, session.phase === 'ready', expire);
  const sharedRoute = useSharedRoute(session.phase === 'ready');
  return (
    <main className="app">
      <Body
        {...props}
        session={session}
        onUnauthorized={expire}
        onProvidersChanged={refreshProviders}
        onAgentChanged={applyAgent}
        {...settingsProps(settings)}
        newAgent={newAgent}
        deepLink={deepLink}
        sharedRoute={sharedRoute}
        onRetry={retry}
        onBootstrap={bootstrap}
      />
    </main>
  );
}
