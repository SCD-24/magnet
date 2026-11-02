import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { AccountMenu } from './account/AccountMenu';
import { NewAgentModal } from './agents/NewAgentModal';
import { useNewAgent, type NewAgentControl } from './agents/useNewAgent';
import { SystemPage } from './system/SystemPage';
import type { SystemApi } from './system/systemApi';
import { useSystemRoute, type SystemRoute } from './system/useSystemRoute';
import { SettingsModal } from './account/SettingsModal';
import type { Api } from './api';
import type { AuthClient, StepUpState } from './auth';
import { ChatShell } from './chat/ChatShell';
import { ChatView } from './chat/ChatView';
import { SharedImageProvider, type SharedImageAccess } from './chat/sharedImageContext';
import { loadIds } from './chat/railPrefs';
import { useDeepLink, type DeepLink } from './deepLink';
import { SharedFilesView } from './files/SharedFilesView';
import { useSharedRoute, type SharedRoute } from './files/useSharedRoute';
import type { ComputerAccess } from './computerApi';
import type { SharedFilesApi } from './sharedFilesApi';
import { ChannelsSettings } from './settings/ChannelsSettings';
import { WelcomePanel } from './onboarding/WelcomePanel';
import { SignedOut } from './SignedOut';
import { SettingsOpenerProvider, type OpenSettingsAt } from './settingsOpener';
import type { SettingsTarget } from './settingsLink';
import type { StreamFactory } from './stream';
import { settingsProps, useSettingsWithShortcut } from './useAppSettings';
import { useSession, type Session, type SessionControl } from './useSession';

/** Injected dependencies of the app. */
export interface AppProps {
  auth: AuthClient;
  api: Api;
  stream: StreamFactory;
  /** Shared files client; without it the Shared files view is not offered. */
  sharedFiles?: SharedFilesApi;
  /** System guidance client; without it the System page is not offered. */
  system?: SystemApi;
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
  onAgentSaved: SessionControl['replaceAgent'];
  onAgentPlaced: SessionControl['placeAgent'];
  onAgentRemoved: SessionControl['removeAgent'];
  onDefaultChanged: SessionControl['setDefaultAgentId'];
  settingsOpen: boolean;
  onSettingsOpen: (open: boolean) => void;
  refreshing: boolean;
  onOpenSettings: () => void;
  onOpenSettingsAt: OpenSettingsAt;
  newAgent: NewAgentControl;
  deepLink: DeepLink;
  sharedRoute: SharedRoute;
  systemRoute: SystemRoute;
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
      onSystem={props.system ? props.systemRoute.show : undefined}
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

/** The session values ChatView shows: the agents, who to greet and the storage scope. */
function sessionChatProps(session: BodyProps['session']) {
  return {
    agents: session.agents,
    archivedAgents: session.archivedAgents,
    defaultAgentId: session.defaultAgentId ?? undefined,
    greetAgentId: session.firstAgentId ?? undefined,
    storageScope: session.username,
  };
}

function agentCallbacks(props: BodyProps) {
  const { onAgentChanged, onAgentSaved, onAgentPlaced, onAgentRemoved, onDefaultChanged } = props;
  return { onAgentChanged, onAgentSaved, onAgentPlaced, onAgentRemoved, onDefaultChanged };
}

function ChatPane(props: BodyProps & { menu: ReactNode; focusComposer: boolean }) {
  const { session, auth, api, stream, newId, onUnauthorized, resume, deepLink } = props;
  return (
    <ChatView
      {...sessionChatProps(session)}
      api={api}
      stream={stream}
      newId={newId}
      stepUp={auth.stepUp}
      onUnauthorized={onUnauthorized}
      resume={resume?.returnTo === undefined ? resume : undefined}
      focus={deepLink.target}
      railFooter={props.menu}
      onOpenSettings={props.onOpenSettings}
      onOpenSharedFiles={props.sharedFiles ? props.sharedRoute.show : undefined}
      computer={props.computer}
      {...agentCallbacks(props)}
      focusComposer={props.focusComposer}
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

function SystemView(props: BodyProps & { systemApi: SystemApi }) {
  return (
    <div className="view">
      <SystemPage
        api={props.systemApi}
        onUnauthorized={props.onUnauthorized}
        onBack={props.systemRoute.hide}
      />
    </div>
  );
}

function NewAgentSlot(props: BodyProps) {
  const { newAgent, session } = props;
  if (!newAgent.open) return null;
  return (
    <NewAgentModal
      api={props.api}
      agents={session.agents}
      archivedAgents={session.archivedAgents}
      hiddenIds={new Set(loadIds('hidden', session.username))}
      onUnauthorized={props.onUnauthorized}
      onClose={newAgent.hide}
      onCreated={newAgent.created}
      onPlaced={props.onAgentPlaced}
      onRemoved={props.onAgentRemoved}
      onOpenAgent={newAgent.openExisting}
    />
  );
}

function Overlays(props: BodyProps) {
  const { settingsOpen, onSettingsOpen } = props;
  return (
    <>
      <NewAgentSlot {...props} />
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
  const systemApi = props.systemRoute.open ? props.system : undefined;
  const { sharedFiles, sharedRoute } = props;
  // Chat replies show the user's /shared/ images inline through this.
  const sharedImages = useMemo<SharedImageAccess | undefined>(
    () => (sharedFiles ? { api: sharedFiles, openFiles: sharedRoute.show } : undefined),
    [sharedFiles, sharedRoute.show],
  );
  // Chat links and notices open Settings at a row through this (e.g. /settings#web-search).
  return (
    <SettingsOpenerProvider value={props.onOpenSettingsAt}>
      <SharedImageProvider value={sharedImages}>
        <div className="view" hidden={sharedApi !== undefined || systemApi !== undefined}>
          <Chat {...props} />
        </div>
        {sharedApi && <SharedView {...props} sharedApi={sharedApi} />}
        {systemApi && <SystemView {...props} systemApi={systemApi} />}
        <Overlays {...props} />
      </SharedImageProvider>
    </SettingsOpenerProvider>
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

/** The handlers that put an edited agent (model, profile) back into the session. */
function agentEditProps(control: SessionControl) {
  return {
    onAgentChanged: control.applyAgent,
    onAgentSaved: control.replaceAgent,
    onAgentPlaced: control.placeAgent,
    onAgentRemoved: control.removeAgent,
    onDefaultChanged: control.setDefaultAgentId,
  };
}

/** The full-page views (Shared files, System), each tied to its own path. */
function useViewRoutes(enabled: boolean) {
  return { sharedRoute: useSharedRoute(enabled), systemRoute: useSystemRoute(enabled) };
}

/**
 * Agent console: orchestrates auth state and renders sign-in, empty or chat views.
 * @param props - injected auth, api, stream and id generator.
 * @returns the console.
 */
export function App(props: AppProps) {
  const control = useSession(props.auth, props.api);
  const { expire, refreshProviders, refresh, retry, bootstrap, ...session } = control;
  const settings = useSettingsWithShortcut(props.resume, refresh, session.phase === 'ready');
  const newAgent = useNewAgent(control, settings.settingsOpen);
  const deepLink = useDeepLink(props.api, session.phase === 'ready', expire);
  const routes = useViewRoutes(session.phase === 'ready');
  return (
    <main className="app">
      <Body
        {...props}
        session={session}
        onUnauthorized={expire}
        onProvidersChanged={refreshProviders}
        {...agentEditProps(control)}
        {...settingsProps(settings)}
        newAgent={newAgent}
        deepLink={deepLink}
        {...routes}
        onRetry={retry}
        onBootstrap={bootstrap}
      />
    </main>
  );
}
