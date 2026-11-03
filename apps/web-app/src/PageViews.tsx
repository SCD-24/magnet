import { AgentsPage } from './agentsPage/AgentsPage';
import type { AgentTemplatesApi } from './agentsPage/agentTemplatesApi';
import type { AgentsRoute } from './agentsPage/useAgentsRoute';
import type { NewAgentControl } from './agents/useNewAgent';
import type { Agent, Api } from './api';
import { SharedFilesView } from './files/SharedFilesView';
import type { SharedRoute } from './files/useSharedRoute';
import type { SharedFilesApi } from './sharedFilesApi';
import type { StreamFactory } from './stream';
import { SystemPage } from './system/SystemPage';
import type { SystemApi } from './system/systemApi';
import type { SystemRoute } from './system/useSystemRoute';
import { ToolsPage } from './tools/ToolsPage';
import type { ToolsApi } from './tools/toolsApi';
import type { ToolsRoute } from './tools/useToolsRoute';

/** What the full-page views need from the app. */
export interface PageViewsProps {
  session: { agents: Agent[]; archivedAgents: Agent[]; defaultAgentId: string | null };
  api: Api;
  stream: StreamFactory;
  onUnauthorized: () => void;
  sharedFiles?: SharedFilesApi;
  system?: SystemApi;
  agentTemplates?: AgentTemplatesApi;
  tools?: ToolsApi;
  toolRequestUrl?: string;
  sharedRoute: SharedRoute;
  systemRoute: SystemRoute;
  agentsRoute: AgentsRoute;
  toolsRoute: ToolsRoute;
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

/** The full-page view whose path is open, if any; each is offered only when its client is given. */
export function PageViews(props: PageViewsProps) {
  const sharedApi = props.sharedRoute.open ? props.sharedFiles : undefined;
  const systemApi = props.systemRoute.open ? props.system : undefined;
  const templatesApi = props.agentsRoute.open ? props.agentTemplates : undefined;
  const toolsApi = props.toolsRoute.open ? props.tools : undefined;
  return (
    <>
      {sharedApi && <SharedView {...props} sharedApi={sharedApi} />}
      {systemApi && <SystemView {...props} systemApi={systemApi} />}
      {templatesApi && <AgentsView {...props} templatesApi={templatesApi} />}
      {toolsApi && <ToolsView {...props} toolsApi={toolsApi} />}
    </>
  );
}

/** True when a full-page view is showing, so the chat is hidden behind it. */
export function pageShown(props: Omit<PageViewsProps, 'onOpenAgent'>): boolean {
  const shown = (open: boolean, api: unknown): boolean => open && api !== undefined;
  return (
    shown(props.sharedRoute.open, props.sharedFiles) ||
    shown(props.systemRoute.open, props.system) ||
    shown(props.agentsRoute.open, props.agentTemplates) ||
    shown(props.toolsRoute.open, props.tools)
  );
}
