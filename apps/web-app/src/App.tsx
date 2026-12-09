import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { AccountMenu } from './account/AccountMenu';
import { NewAgentModal } from './agents/NewAgentModal';
import { useNewAgent, type NewAgentControl } from './agents/useNewAgent';
import { PageViews, pageShown } from './PageViews';
import type { AgentTemplatesApi } from './agentsPage/agentTemplatesApi';
import type { SystemApi } from './system/systemApi';
import type { AdminApi } from './admin/adminApi';
import { AccountStatusScreen } from './AccountStatusScreen';
import type { ToolsApi } from './tools/toolsApi';
import type { ConnectionsApi } from './connections/connectionsApi';
import type { SkillsApi } from './skills/skillsApi';
import type { BrainApi } from './brain/brainApi';
import type { ReviewApi } from './review/reviewApi';
import { useReviewCount } from './review/useReviewCount';
import { useViewRoutes, type ViewRoutes } from './review/useViewRoutes';
import type { Agent, Api } from './api';
import type { AuthClient, StepUpState } from './auth';
import { ChatShell } from './chat/ChatShell';
import { ChatView } from './chat/ChatView';
import { SubAgentsProvider } from './agents/SubAgentsSection';
import { SharedImageProvider, type SharedImageAccess } from './chat/sharedImageContext';
import { loadIds } from './chat/railPrefs';
import type { AgentPanelSection } from './chat/useAgentPanel';
import { useDeepLink, type DeepLink } from './deepLink';
import type { AccountErasureApi } from './accountErasureApi';
import type { ComputerAccess } from './computerApi';
import type { SharedFilesApi } from './sharedFilesApi';
import { GateProvider } from './gate/GateContext';
import { DevelopmentProvider, useDevelopmentProbe } from './development/DevelopmentContext';
import type { DevelopmentApi } from './development/developmentApi';
import { WelcomePanel } from './onboarding/WelcomePanel';
import { ProviderGateProvider } from './onboarding/providerGate';
import { SignedOut } from './SignedOut';
import { ErasureGate } from './ErasurePendingScreen';
import { AgentOpenerProvider, type AgentOpener } from './agentOpener';
import { SettingsOpenerProvider, type OpenSettingsAt } from './settingsOpener';
import type { SettingsPageId } from './settings/settingsRoutes';
import type { StreamFactory } from './stream';
import { settingsProps, useSettingsWithShortcut } from './useAppSettings';
import { ThemedMain } from './ThemedMain';
import type { PreferencesApi } from './theme/preferencesApi';
import { useSession, type Session, type SessionControl } from './useSession';
import type { AccountPhase, Phase } from './useSession';
import { LicenseNotice } from './license/LicenseNotice';
import { AwayBanner } from './chat/AwayNotices';
import { openChatFor } from './chat/openChatFor';
import { VersionBanner } from './version/VersionBanner';
import { SignOutProvider } from './chat/commands/signOutContext';

/** Injected dependencies of the app. */
export interface AppProps {
  auth: AuthClient;
  api: Api;
  stream: StreamFactory;
  /** Shared files client; without it the Shared files view is not offered. */
  sharedFiles?: SharedFilesApi;
  /** System guidance client; without it the System page is not offered. */
  system?: SystemApi;
  /** Admin client; without it the Admin page and menu item are not offered. */
  admin?: AdminApi;
  /** Agent definitions client; without it the Agents page is not offered. */
  agentTemplates?: AgentTemplatesApi;
  /** Skills client; without it the Skills page is not offered. */
  skills?: SkillsApi;
  /** Brain client; without it the Lessons page is not offered. */
  brain?: BrainApi;
  /** Tool defaults client; without it the Tools page is not offered. */
  tools?: ToolsApi;
  /** Connections client; without it the Connections page is not offered. */
  connections?: ConnectionsApi;
  /** Skill proposals client; without it the Review page and menu item are not offered. */
  review?: ReviewApi;
  /** Preferences client; without it the theme stays on the stored hint and is not saved. */
  preferences?: PreferencesApi;
  /** Development settings client; without it the Development page is not offered. */
  development?: DevelopmentApi;
  /** Where the Tools page's "Request a tool" link goes. */
  toolRequestUrl?: string;
  /** Computer client and stream for the Computer tab of the agent panel. */
  computer?: ComputerAccess;
  /** Account erasure client; without it the deletion notice has no cancel button. */
  accountErasure?: AccountErasureApi;
  newId: () => string;
  /** Shown on the sign-in prompt, e.g. after a failed redirect callback. */
  signInError?: string;
  /** Step-up state returned by a completed redirect callback. */
  resume?: StepUpState;
}

/** The app's clients with the route of each full-page view. */
type RoutedApp = AppProps & ViewRoutes;

type BodyProps = RoutedApp & {
  developmentOn: boolean;
  session: Session;
  onUnauthorized: () => void;
  onProvidersChanged: (ready?: boolean) => void;
  onLicenseChanged: () => void;
  onAgentChanged: SessionControl['applyAgent'];
  onAgentSaved: SessionControl['replaceAgent'];
  onAgentPlaced: SessionControl['placeAgent'];
  onAgentRemoved: SessionControl['removeAgent'];
  onDefaultChanged: SessionControl['setDefaultAgentId'];
  refreshing: boolean;
  onOpenSettings: () => void;
  onOpenSettingsAt: OpenSettingsAt;
  newAgent: NewAgentControl;
  deepLink: DeepLink;
  onRetry: () => void;
  onBootstrap: () => Promise<void>;
};

import { GatedNotice, Status, WithMenu } from './AppNotices';

/** Opens one settings page when its client is given; the menu item is omitted otherwise. */
function pageOpener(props: BodyProps, page: SettingsPageId, client: unknown) {
  return client === undefined ? undefined : () => props.settingsRoute.show(page);
}

function Chat(props: BodyProps) {
  const { session, auth } = props;
  const reviewCount = useReviewCount(props.review);
  const menu = (
    <AccountMenu
      username={session.username}
      onReview={props.review ? props.reviewRoute.show : undefined}
      reviewCount={reviewCount}
      onSettings={props.onOpenSettings}
      onSignOut={() => void auth.signOut()}
    />
  );
  // The chat's /logout command signs out through this.
  return (
    <SignOutProvider value={auth.signOut}>
      <ChatGate {...props} menu={menu} />
    </SignOutProvider>
  );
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
  const gate = useMemo(() => ({ onConnect: onOpenSettings }), [onOpenSettings]);
  const empty = session.agents.length === 0;
  const welcomed = useWelcomed(empty && !gated);
  if (empty) return gated ? notice : <EmptyGate {...props} />;
  if (deepLink.phase === 'loading') return gated ? notice : <Status text="Opening approval…" />;
  // TODO(t-1 review): remove this cast once ProviderGateProvider accepts null
  const value = (gated ? gate : null) as typeof gate;
  return (
    <>
      {!gated && deepLink.notice && <Status text={deepLink.notice} />}
      <ProviderGateProvider value={value}>
        <div data-testid="chat-pane" style={{ display: 'contents' }}>
          <ChatPane {...props} focusComposer={welcomed || session.firstAgentId !== null} />
        </div>
      </ProviderGateProvider>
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
      {...{ api, stream, newId }}
      stepUp={auth.stepUp}
      onUnauthorized={onUnauthorized}
      resume={resume?.returnTo === undefined ? resume : undefined}
      focus={deepLink.target}
      railFooter={props.menu}
      onOpenSettings={props.onOpenSettings}
      onOpenSharedFiles={props.sharedFiles ? props.sharedRoute.show : undefined}
      onOpenComputer={pageOpener(props, 'shared-computer', props.computer?.shared)}
      computer={props.computer}
      connections={props.connections}
      {...agentCallbacks(props)}
      focusComposer={props.focusComposer}
      onNewAgent={props.newAgent.show}
      onNewAgentThen={props.newAgent.showThen}
      onNewAgentFrom={props.newAgent.showFrom}
      openAgent={props.newAgent.openAgent}
    />
  );
}

/** Opens an agent in the chat, leaving Settings (if open) so the chat can take focus. */
function openAgentFor(props: BodyProps): (id: string, section?: AgentPanelSection) => void {
  return (id, section) => {
    props.settingsRoute.leave();
    props.newAgent.openExisting(id, undefined, section);
  };
}

function NewAgentSlot(props: BodyProps) {
  const { newAgent, session } = props;
  if (!newAgent.open) return null;
  const created = (agent: Agent): void => {
    props.settingsRoute.leave();
    newAgent.created(agent);
  };
  return (
    <NewAgentModal
      api={props.api}
      agents={session.agents}
      archivedAgents={session.archivedAgents}
      hiddenIds={new Set(loadIds('hidden', session.username))}
      onUnauthorized={props.onUnauthorized}
      onClose={newAgent.hide}
      onCreated={created}
      onPlaced={props.onAgentPlaced}
      onRemoved={props.onAgentRemoved}
      onOpenAgent={openAgentFor(props)}
      templates={props.agentTemplates}
      initialTemplate={newAgent.template}
    />
  );
}

/** What chat replies need to turn an agent link into a pill that opens that agent's chat. */
function agentOpenerFor(props: BodyProps): AgentOpener {
  const { agents, archivedAgents } = props.session;
  return { agents, archivedAgents, open: openAgentFor(props) };
}

/** The notices above every view: the version skew and the license state, version first. */
function Banners(props: BodyProps) {
  const { session, settingsRoute } = props;
  return (
    <>
      <VersionBanner />
      <AwayBanner covered={pageShown(props)} onOpen={openChatFor(props)} />
      <LicenseNotice
        license={session.license}
        isAdmin={session.isAdmin}
        onLicensePage={settingsRoute.page === 'license'}
      />
    </>
  );
}

function Ready(props: BodyProps) {
  const { sharedFiles, sharedRoute } = props;
  // Chat replies show the user's /shared/ images inline through this.
  const sharedImages = useMemo<SharedImageAccess | undefined>(
    () => (sharedFiles ? { api: sharedFiles, openFiles: sharedRoute.show } : undefined),
    [sharedFiles, sharedRoute.show],
  );
  // Chat links and notices open Settings at a row through this (e.g. /settings#web-search).
  return (
    <SettingsOpenerProvider value={props.onOpenSettingsAt}>
      <AgentOpenerProvider value={agentOpenerFor(props)}>
        <SharedImageProvider value={sharedImages}>
          <SubAgentsProvider value={props.api.listSubAgents}>
            <GateProvider gate={props.api.gate}>
              <Banners {...props} />
              <div className="view" hidden={pageShown(props)}>
                <Chat {...props} />
              </div>
              <PageViews {...props} onOpenAgent={openAgentFor(props)} />
              <NewAgentSlot {...props} />
            </GateProvider>
          </SubAgentsProvider>
        </SharedImageProvider>
      </AgentOpenerProvider>
    </SettingsOpenerProvider>
  );
}

/** Whether a session phase shows the account status screen instead of the app. */
function isAccountPhase(phase: Phase): phase is AccountPhase {
  return phase === 'pending' || phase === 'rejected' || phase === 'suspended';
}

function Body(props: BodyProps) {
  const { session } = props;
  if (session.phase === 'loading') return <ChatShell mode="loading" />;
  if (session.phase === 'error') {
    const message = session.error ?? 'Could not load your agents.';
    return <ChatShell mode="error" message={message} onRetry={props.onRetry} />;
  }
  if (session.phase === 'erasure_pending') return <ErasureGate {...props} />;
  if (isAccountPhase(session.phase)) {
    return (
      <AccountStatusScreen status={session.phase} onSignOut={() => void props.auth.signOut()} />
    );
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

/** Reads the development probe whenever the session becomes ready and shares it with the body. */
function DevelopedBody(props: Omit<BodyProps, 'developmentOn'>) {
  const probe = useDevelopmentProbe(props.development, props.session.phase === 'ready');
  return (
    <DevelopmentProvider client={props.development} probe={probe}>
      <Body {...props} developmentOn={probe.on} />
    </DevelopmentProvider>
  );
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

/**
 * Agent console: orchestrates auth state and renders sign-in, empty or chat views.
 * @param props - injected auth, api, stream and id generator.
 * @returns the console.
 */
export function App(props: AppProps) {
  const control = useSession(props.auth, props.api);
  const { expire, refreshProviders, refresh, retry, bootstrap, ...session } = control;
  const ready = session.phase === 'ready';
  const routes = useViewRoutes(ready);
  const settings = useSettingsWithShortcut(props.resume, refresh, ready, routes.settingsRoute);
  const newAgent = useNewAgent(control, false);
  const deepLink = useDeepLink(props.api, ready, expire);
  return (
    <ThemedMain api={props.preferences} ready={ready}>
      <DevelopedBody
        {...props}
        {...{ session, newAgent, deepLink }}
        onUnauthorized={expire}
        onProvidersChanged={refreshProviders}
        onLicenseChanged={() => void refresh()}
        {...agentEditProps(control)}
        {...settingsProps(settings)}
        {...routes}
        onRetry={retry}
        onBootstrap={bootstrap}
      />
    </ThemedMain>
  );
}
