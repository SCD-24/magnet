import type { AgentTemplatesApi } from './agentsPage/agentTemplatesApi';
import type { NewAgentControl } from './agents/useNewAgent';
import type { Agent, Api } from './api';
import type { AgentPanelSection } from './chat/useAgentPanel';
import type { License } from './apiTypes';
import type { AuthClient, StepUpState } from './auth';
import type { BrainApi } from './brain/brainApi';
import type { DevelopmentApi } from './development/developmentApi';
import type { ComputerAccess } from './computerApi';
import type { ConnectionsApi } from './connections/connectionsApi';
import { OAuthCallback, type OAuthCallbackRoute } from './connections/OAuthCallback';
import { SharedFilesView } from './files/SharedFilesView';
import type { SharedRoute } from './files/useSharedRoute';
import { ReviewPage } from './review/ReviewPage';
import type { ReviewApi } from './review/reviewApi';
import type { ReviewRoute } from './review/useReviewRoute';
import type { AdminApi } from './admin/adminApi';
import type { SettingsRoute } from './settings/useSettingsRoute';
import { SettingsView, settingsShown } from './SettingsView';
import type { SharedFilesApi } from './sharedFilesApi';
import type { SkillsApi } from './skills/skillsApi';
import type { StreamFactory } from './stream';
import type { SystemApi } from './system/systemApi';
import type { ToolsApi } from './tools/toolsApi';

/** What the full-page views need from the app. */
export interface PageViewsProps {
  session: {
    agents: Agent[];
    archivedAgents: Agent[];
    defaultAgentId: string | null;
    isAdmin: boolean;
    /** License status; absent or null when the server does not report it. */
    license?: License | null;
  };
  api: Api;
  auth: Pick<AuthClient, 'stepUp'>;
  stream: StreamFactory;
  onUnauthorized: () => void;
  /** Step-up state returned by a redirect callback; the Account page resumes from it. */
  resume?: StepUpState;
  /** Called after a model provider is connected or disconnected. */
  onProvidersChanged: (ready?: boolean) => void;
  /** True while the agents are refetched after Settings was opened; Account waits for it. */
  refreshing: boolean;
  sharedFiles?: SharedFilesApi;
  system?: SystemApi;
  admin?: AdminApi;
  /** Reloads the session after a license key was saved. */
  onLicenseChanged?: () => void;
  /** Its `shared` client offers the Shared computer page. */
  computer?: Pick<ComputerAccess, 'shared'>;
  agentTemplates?: AgentTemplatesApi;
  skills?: SkillsApi;
  brain?: BrainApi;
  tools?: ToolsApi;
  connections?: ConnectionsApi;
  review?: ReviewApi;
  development?: DevelopmentApi;
  /** True when the deployment has the development feature on. */
  developmentOn?: boolean;
  toolRequestUrl?: string;
  sharedRoute: SharedRoute;
  settingsRoute: SettingsRoute;
  reviewRoute: ReviewRoute;
  oauthCallbackRoute: OAuthCallbackRoute;
  newAgent: Pick<NewAgentControl, 'show' | 'showFrom'>;
  /** Leaves the settings area and opens the agent in the chat. */
  onOpenAgent: (id: string, section?: AgentPanelSection) => void;
  onAgentPlaced: (agent: Agent) => void;
  onAgentRemoved: (id: string) => void;
}

function SharedView(props: PageViewsProps & { sharedApi: SharedFilesApi }) {
  return (
    <div className="view">
      <SharedFilesView
        api={props.sharedApi}
        agents={props.session.agents}
        roomsApi={props.api}
        stream={props.stream}
        onUnauthorized={props.onUnauthorized}
        onBack={props.sharedRoute.hide}
      />
    </div>
  );
}

/** The Review page; opening a drafting agent leaves it so the chat can take focus. */
function ReviewView(props: PageViewsProps & { reviewApi: ReviewApi }) {
  const openAgent = (id: string): void => {
    props.reviewRoute.leave();
    props.onOpenAgent(id);
  };
  return (
    <div className="view">
      <ReviewPage
        api={props.reviewApi}
        onUnauthorized={props.onUnauthorized}
        onOpenAgent={openAgent}
        onBack={props.reviewRoute.hide}
      />
    </div>
  );
}

/** The `/oauth/callback` page; on return the Connections page opens in its place. */
function OAuthCallbackView(props: PageViewsProps & { connectionsApi: ConnectionsApi }) {
  const done = (): void => {
    props.oauthCallbackRoute.finish();
    props.settingsRoute.show('connections');
  };
  return (
    <div className="view">
      <OAuthCallback
        api={props.connectionsApi}
        onUnauthorized={props.onUnauthorized}
        onDone={done}
      />
    </div>
  );
}

/**
 * The full-page view whose path is open, if any; each is offered only when its client is given.
 * @param props - the app's clients, session, routes and handlers.
 * @returns the open views.
 */
export function PageViews(props: PageViewsProps) {
  const sharedApi = props.sharedRoute.open ? props.sharedFiles : undefined;
  const reviewApi = props.reviewRoute.open ? props.review : undefined;
  const callbackApi = props.oauthCallbackRoute.open ? props.connections : undefined;
  return (
    <>
      {sharedApi && <SharedView {...props} sharedApi={sharedApi} />}
      <SettingsView {...props} />
      {reviewApi && <ReviewView {...props} reviewApi={reviewApi} />}
      {callbackApi && <OAuthCallbackView {...props} connectionsApi={callbackApi} />}
    </>
  );
}

/**
 * True when a full-page view is showing, so the chat is hidden behind it.
 * @param props - the app's clients and routes.
 * @returns whether a view covers the chat.
 */
export function pageShown(props: Omit<PageViewsProps, 'onOpenAgent'>): boolean {
  const shown = (open: boolean, api: unknown): boolean => open && api !== undefined;
  return (
    shown(props.sharedRoute.open, props.sharedFiles) ||
    settingsShown(props) ||
    shown(props.reviewRoute.open, props.review) ||
    shown(props.oauthCallbackRoute.open, props.connections)
  );
}
