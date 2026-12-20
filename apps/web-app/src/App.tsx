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

export interface AppProps {
  auth: AuthClient;
  api: Api;
  stream: StreamFactory;
  sharedFiles?: SharedFilesApi;
  system?: SystemApi;
  admin?: AdminApi;
  agentTemplates?: AgentTemplatesApi;
  skills?: SkillsApi;
  brain?: BrainApi;
  tools?: ToolsApi;
  connections?: ConnectionsApi;
  review?: ReviewApi;
  preferences?: PreferencesApi;
  development?: DevelopmentApi;
  toolRequestUrl?: string;
  computer?: ComputerAccess;
  accountErasure?: AccountErasureApi;
  newId: () => string;
  signInError?: string;
  resume?: StepUpState;
}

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
  return (
    <SignOutProvider value={auth.signOut}>
      <ChatGate {...props} menu={menu} />
    </SignOutProvider>
  );
}

function useWelcomed(show: boolean): boolean {
  const [welcomed, setWelcomed] = useState(false);
  useEffect(() => {
    if (show) setWelcomed(true);
  }, [show]);
  return welcomed;
}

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
  return (
    <>
      {!gated && deepLink.notice && <Status text={deepLink.notice} />}
      <ProviderGateProvider value={gated ? gate : null}>
        <div data-testid="chat-pane" style={{ display: 'contents' }}>
          <ChatPane {...props} focusComposer={welcomed || session.firstAgentId !== null} />
        </div>
      </ProviderGateProvider>
    </>
  );
}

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

function agentOpenerFor(props: BodyProps): AgentOpener {
  const { agents, archivedAgents } = props.session;
  return { agents, archivedAgents, open: openAgentFor(props) };
}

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
  const sharedImages = useMemo<SharedImageAccess | undefined>(
    () => (sharedFiles ? { api: sharedFiles, openFiles: sharedRoute.show } : undefined),
    [sharedFiles, sharedRoute.show],
  );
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

function DevelopedBody(props: Omit<BodyProps, 'developmentOn'>) {
  const probe = useDevelopmentProbe(props.development, props.session.phase === 'ready');
  return (
    <DevelopmentProvider client={props.development} probe={probe}>
      <Body {...props} developmentOn={probe.on} />
    </DevelopmentProvider>
  );
}

function agentEditProps(control: SessionControl) {
  return {
    onAgentChanged: control.applyAgent,
    onAgentSaved: control.replaceAgent,
    onAgentPlaced: control.placeAgent,
    onAgentRemoved: control.removeAgent,
    onDefaultChanged: control.setDefaultAgentId,
  };
}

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
