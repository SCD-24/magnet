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

export interface PageViewsProps {
  session: {
    agents: Agent[];
    archivedAgents: Agent[];
    defaultAgentId: string | null;
    isAdmin: boolean;
    license?: License | null;
  };
  api: Api;
  auth: Pick<AuthClient, 'stepUp'>;
  stream: StreamFactory;
  onUnauthorized: () => void;
  resume?: StepUpState;
  onProvidersChanged: (ready?: boolean) => void;
  refreshing: boolean;
  sharedFiles?: SharedFilesApi;
  system?: SystemApi;
  admin?: AdminApi;
  onLicenseChanged?: () => void;
  computer?: Pick<ComputerAccess, 'shared'>;
  agentTemplates?: AgentTemplatesApi;
  skills?: SkillsApi;
  brain?: BrainApi;
  tools?: ToolsApi;
  connections?: ConnectionsApi;
  review?: ReviewApi;
  development?: DevelopmentApi;
  developmentOn?: boolean;
  toolRequestUrl?: string;
  sharedRoute: SharedRoute;
  settingsRoute: SettingsRoute;
  reviewRoute: ReviewRoute;
  oauthCallbackRoute: OAuthCallbackRoute;
  newAgent: Pick<NewAgentControl, 'show' | 'showFrom'>;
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

export function pageShown(props: Omit<PageViewsProps, 'onOpenAgent'>): boolean {
  const shown = (open: boolean, api: unknown): boolean => open && api !== undefined;
  return (
    shown(props.sharedRoute.open, props.sharedFiles) ||
    settingsShown(props) ||
    shown(props.reviewRoute.open, props.review) ||
    shown(props.oauthCallbackRoute.open, props.connections)
  );
}
