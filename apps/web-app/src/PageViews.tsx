import { BrainPage } from './brain/BrainPage';
import type { BrainApi } from './brain/brainApi';
import type { BrainRoute } from './brain/useBrainRoute';
import { AgentsPage } from './agentsPage/AgentsPage';
import type { AgentTemplatesApi } from './agentsPage/agentTemplatesApi';
import type { AgentsRoute } from './agentsPage/useAgentsRoute';
import type { NewAgentControl } from './agents/useNewAgent';
import type { Agent, Api } from './api';
import type { ComputerAccess } from './computerApi';
import { ConnectionsPage } from './connections/ConnectionsPage';
import type { ConnectionsApi } from './connections/connectionsApi';
import { OAuthCallback, type OAuthCallbackRoute } from './connections/OAuthCallback';
import type { ConnectionsRoute } from './connections/useConnectionsRoute';
import { SharedFilesView } from './files/SharedFilesView';
import type { SharedRoute } from './files/useSharedRoute';
import { ReviewPage } from './review/ReviewPage';
import type { ReviewApi } from './review/reviewApi';
import type { ReviewRoute } from './review/useReviewRoute';
import type { SharedFilesApi } from './sharedFilesApi';
import { SharedComputerPage } from './sharedComputer/SharedComputerPage';
import type { ComputerRoute } from './sharedComputer/useComputerRoute';
import type { StreamFactory } from './stream';
import { SkillsPage } from './skills/SkillsPage';
import type { SkillsApi } from './skills/skillsApi';
import type { SkillsRoute } from './skills/useSkillsRoute';
import { AdminPage } from './admin/AdminPage';
import type { AdminApi } from './admin/adminApi';
import type { AdminRoute } from './admin/useAdminRoute';
import { SystemPage } from './system/SystemPage';
import type { SystemApi } from './system/systemApi';
import type { SystemRoute } from './system/useSystemRoute';
import { ToolsPage } from './tools/ToolsPage';
import type { ToolsApi } from './tools/toolsApi';
import type { ToolsRoute } from './tools/useToolsRoute';

/** What the full-page views need from the app. */
export interface PageViewsProps {
  session: {
    agents: Agent[];
    archivedAgents: Agent[];
    defaultAgentId: string | null;
    isAdmin: boolean;
  };
  api: Api;
  stream: StreamFactory;
  onUnauthorized: () => void;
  sharedFiles?: SharedFilesApi;
  system?: SystemApi;
  admin?: AdminApi;
  /** Its `shared` client offers the Computer page. */
  computer?: Pick<ComputerAccess, 'shared'>;
  agentTemplates?: AgentTemplatesApi;
  skills?: SkillsApi;
  brain?: BrainApi;
  tools?: ToolsApi;
  connections?: ConnectionsApi;
  review?: ReviewApi;
  toolRequestUrl?: string;
  sharedRoute: SharedRoute;
  systemRoute: SystemRoute;
  adminRoute: AdminRoute;
  computerRoute: ComputerRoute;
  agentsRoute: AgentsRoute;
  skillsRoute: SkillsRoute;
  brainRoute: BrainRoute;
  toolsRoute: ToolsRoute;
  connectionsRoute: ConnectionsRoute;
  reviewRoute: ReviewRoute;
  oauthCallbackRoute: OAuthCallbackRoute;
  newAgent: Pick<NewAgentControl, 'show' | 'showFrom'>;
  /** Leaves the Agents page and opens the agent in the chat. */
  onOpenAgent: (id: string) => void;
  onAgentPlaced: (agent: Agent) => void;
  onAgentRemoved: (id: string) => void;
}

function SharedView(props: PageViewsProps & { sharedApi: SharedFilesApi }) {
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

function SystemView(props: PageViewsProps & { systemApi: SystemApi }) {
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

function AdminView(props: PageViewsProps & { adminApi: AdminApi }) {
  return (
    <div className="view">
      <AdminPage
        api={props.adminApi}
        isAdmin={props.session.isAdmin}
        onUnauthorized={props.onUnauthorized}
        onBack={props.adminRoute.hide}
      />
    </div>
  );
}

/** Opens Shared files from the Computer page; undefined when the app has no Shared files view. */
function openSharedFor(props: PageViewsProps): (() => void) | undefined {
  if (!props.sharedFiles) return undefined;
  return () => {
    props.sharedRoute.show();
    // The address is /shared by now, so leaving adds no history entry; the files title takes focus.
    props.computerRoute.leave();
  };
}

/** The Computer page, when its path is open and the user-level computer client is given. */
function ComputerView(props: PageViewsProps) {
  const api = props.computerRoute.open ? props.computer?.shared : undefined;
  if (!api) return null;
  return (
    <div className="view">
      <SharedComputerPage
        api={api}
        onUnauthorized={props.onUnauthorized}
        onBack={props.computerRoute.hide}
        onOpenSharedFiles={openSharedFor(props)}
      />
    </div>
  );
}

function AgentsView(props: PageViewsProps & { templatesApi: AgentTemplatesApi }) {
  const { session, newAgent } = props;
  return (
    <div className="view">
      <AgentsPage
        templates={props.templatesApi}
        api={props.api}
        agents={session.agents}
        archivedAgents={session.archivedAgents}
        defaultAgentId={session.defaultAgentId ?? undefined}
        onUnauthorized={props.onUnauthorized}
        onOpenAgent={props.onOpenAgent}
        onNewAgent={newAgent.show}
        onCreateFrom={newAgent.showFrom}
        onAgentPlaced={props.onAgentPlaced}
        onAgentRemoved={props.onAgentRemoved}
        onBack={props.agentsRoute.hide}
      />
    </div>
  );
}

/** Opens the Tools page from the Skills page; undefined when the app has no Tools page. */
function openToolsFor(props: PageViewsProps): (() => void) | undefined {
  if (!props.tools) return undefined;
  return () => {
    props.toolsRoute.show();
    // The address is /tools by now, so leaving adds no history entry; the Tools title takes focus.
    props.skillsRoute.leave();
  };
}

function SkillsView(props: PageViewsProps & { skillsApi: SkillsApi }) {
  return (
    <div className="view">
      <SkillsPage
        api={props.skillsApi}
        agentTools={props.api}
        agents={props.session.agents}
        onUnauthorized={props.onUnauthorized}
        onOpenTools={openToolsFor(props)}
        onBack={props.skillsRoute.hide}
      />
    </div>
  );
}

function BrainView(props: PageViewsProps & { brainApi: BrainApi }) {
  return (
    <div className="view">
      <BrainPage
        api={props.brainApi}
        agents={props.session.agents}
        onUnauthorized={props.onUnauthorized}
        onBack={props.brainRoute.hide}
      />
    </div>
  );
}

function ToolsView(props: PageViewsProps & { toolsApi: ToolsApi }) {
  return (
    <div className="view">
      <ToolsPage
        api={props.toolsApi}
        onUnauthorized={props.onUnauthorized}
        requestUrl={props.toolRequestUrl ?? ''}
        onBack={props.toolsRoute.hide}
      />
    </div>
  );
}

function ConnectionsView(props: PageViewsProps & { connectionsApi: ConnectionsApi }) {
  return (
    <div className="view">
      <ConnectionsPage
        api={props.connectionsApi}
        onUnauthorized={props.onUnauthorized}
        onBack={props.connectionsRoute.hide}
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
    props.connectionsRoute.show();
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

/** The full-page view whose path is open, if any; each is offered only when its client is given. */
export function PageViews(props: PageViewsProps) {
  return (
    <>
      <FirstViews {...props} />
      <LastViews {...props} />
    </>
  );
}

function FirstViews(props: PageViewsProps) {
  const sharedApi = props.sharedRoute.open ? props.sharedFiles : undefined;
  const systemApi = props.systemRoute.open ? props.system : undefined;
  const adminApi = props.adminRoute.open ? props.admin : undefined;
  const templatesApi = props.agentsRoute.open ? props.agentTemplates : undefined;
  return (
    <>
      {sharedApi && <SharedView {...props} sharedApi={sharedApi} />}
      {systemApi && <SystemView {...props} systemApi={systemApi} />}
      {adminApi && <AdminView {...props} adminApi={adminApi} />}
      <ComputerView {...props} />
      {templatesApi && <AgentsView {...props} templatesApi={templatesApi} />}
    </>
  );
}

function LastViews(props: PageViewsProps) {
  const skillsApi = props.skillsRoute.open ? props.skills : undefined;
  const brainApi = props.brainRoute.open ? props.brain : undefined;
  const toolsApi = props.toolsRoute.open ? props.tools : undefined;
  const connectionsApi = props.connectionsRoute.open ? props.connections : undefined;
  const reviewApi = props.reviewRoute.open ? props.review : undefined;
  const callbackApi = props.oauthCallbackRoute.open ? props.connections : undefined;
  return (
    <>
      {skillsApi && <SkillsView {...props} skillsApi={skillsApi} />}
      {brainApi && <BrainView {...props} brainApi={brainApi} />}
      {toolsApi && <ToolsView {...props} toolsApi={toolsApi} />}
      {connectionsApi && <ConnectionsView {...props} connectionsApi={connectionsApi} />}
      {reviewApi && <ReviewView {...props} reviewApi={reviewApi} />}
      {callbackApi && <OAuthCallbackView {...props} connectionsApi={callbackApi} />}
    </>
  );
}

/** True when a full-page view is showing, so the chat is hidden behind it. */
export function pageShown(props: Omit<PageViewsProps, 'onOpenAgent'>): boolean {
  const shown = (open: boolean, api: unknown): boolean => open && api !== undefined;
  return (
    shown(props.sharedRoute.open, props.sharedFiles) ||
    shown(props.systemRoute.open, props.system) ||
    shown(props.adminRoute.open, props.admin) ||
    shown(props.computerRoute.open, props.computer?.shared) ||
    shown(props.agentsRoute.open, props.agentTemplates) ||
    shown(props.skillsRoute.open, props.skills) ||
    shown(props.brainRoute.open, props.brain) ||
    shown(props.toolsRoute.open, props.tools) ||
    shown(props.connectionsRoute.open, props.connections) ||
    shown(props.reviewRoute.open, props.review) ||
    shown(props.oauthCallbackRoute.open, props.connections)
  );
}
