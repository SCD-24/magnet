import type { Agent } from './api';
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
  session: { agents: Agent[] };
  stream: StreamFactory;
  onUnauthorized: () => void;
  sharedFiles?: SharedFilesApi;
  system?: SystemApi;
  tools?: ToolsApi;
  toolRequestUrl?: string;
  sharedRoute: SharedRoute;
  systemRoute: SystemRoute;
  toolsRoute: ToolsRoute;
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
  const toolsApi = props.toolsRoute.open ? props.tools : undefined;
  return (
    <>
      {sharedApi && <SharedView {...props} sharedApi={sharedApi} />}
      {systemApi && <SystemView {...props} systemApi={systemApi} />}
      {toolsApi && <ToolsView {...props} toolsApi={toolsApi} />}
    </>
  );
}

/** True when a full-page view is showing, so the chat is hidden behind it. */
export function pageShown(props: PageViewsProps): boolean {
  const shown = (open: boolean, api: unknown): boolean => open && api !== undefined;
  return (
    shown(props.sharedRoute.open, props.sharedFiles) ||
    shown(props.systemRoute.open, props.system) ||
    shown(props.toolsRoute.open, props.tools)
  );
}
