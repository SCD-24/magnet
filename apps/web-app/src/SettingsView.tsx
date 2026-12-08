import type { ReactNode } from 'react';
import { AdminPage } from './admin/AdminPage';
import { AgentsPage } from './agentsPage/AgentsPage';
import { BrainPage } from './brain/BrainPage';
import { ConnectionsPage } from './connections/ConnectionsPage';
import { DevelopmentPage } from './development/DevelopmentPage';
import { LicensePage } from './license/LicensePage';
import type { PageViewsProps } from './PageViews';
import {
  AboutSettings,
  AccountRefreshing,
  AccountSettings,
  AppearanceSettings,
} from './settings/ChannelsSettings';
import { SettingsShell } from './settings/SettingsShell';
import type { SettingsPageId } from './settings/settingsRoutes';
import { SharedComputerPage } from './sharedComputer/SharedComputerPage';
import { SkillsPage } from './skills/SkillsPage';
import { SystemPage } from './system/SystemPage';
import { ToolsPage } from './tools/ToolsPage';
import { UsagePage } from './usage/UsagePage';

type Props = Omit<PageViewsProps, 'onOpenAgent'>;
type ViewProps = PageViewsProps;
type Render = (props: ViewProps, row?: string) => ReactNode;

const ALWAYS: ReadonlyArray<SettingsPageId> = ['account', 'appearance', 'about'];

/**
 * The settings pages the viewer may open: the personal pages, each page whose client is given,
 * and People and License for admins.
 * @param props - the app's clients and session.
 * @returns the page ids, for the sidebar.
 */
export function availableSettingsPages(props: Props): SettingsPageId[] {
  const offered: Array<[SettingsPageId, unknown]> = [
    ['agents', props.agentTemplates],
    ['usage', props.api],
    ['skills', props.skills],
    ['tools', props.tools],
    ['connections', props.connections],
    ['lessons', props.brain],
    ['development', props.developmentOn ? props.development : undefined],
    ['shared-computer', props.computer?.shared],
    ['agent-guidance', props.system],
    ['people', props.session.isAdmin ? props.admin : undefined],
    ['license', props.session.isAdmin ? true : undefined],
  ];
  const given = offered.filter(([, client]) => client !== undefined).map(([id]) => id);
  return [...ALWAYS, ...given];
}

/**
 * Whether the open settings page can be shown. People is shown to anyone when its client is
 * given: non-admins get its 403 page.
 * @param props - the app's clients, session and settings route.
 * @returns true when a settings page covers the chat.
 */
export function settingsShown(props: Props): boolean {
  const { page } = props.settingsRoute;
  if (page === undefined) return false;
  if (page === 'people') return props.admin !== undefined;
  return availableSettingsPages(props).includes(page);
}

/** Opens Shared files from the Computer page; undefined when the app has no Shared files view. */
function openSharedFor(props: ViewProps): (() => void) | undefined {
  if (!props.sharedFiles) return undefined;
  return () => {
    props.sharedRoute.show();
    // The address is /shared by now, so leaving adds no history entry; the files title takes focus.
    props.settingsRoute.leave();
  };
}

/** Opens the Tools page from the Skills page; undefined when the app has no Tools page. */
function openToolsFor(props: ViewProps): (() => void) | undefined {
  if (!props.tools) return undefined;
  return () => props.settingsRoute.show('tools');
}

function AccountView(props: ViewProps & { row?: string }) {
  if (props.refreshing) return <AccountRefreshing />;
  return (
    <AccountSettings
      api={props.api}
      stepUp={props.auth.stepUp}
      onUnauthorized={props.onUnauthorized}
      linkCode={props.resume?.linkCode}
      resumeSkipAll={props.resume?.skipAll}
      resumeDestinations={props.resume}
      onProvidersChanged={props.onProvidersChanged}
      onOpenAgentComputer={(id) => props.onOpenAgent(id, 'computer')}
      row={props.row}
    />
  );
}

function AgentsView(props: ViewProps) {
  const { session, newAgent, agentTemplates } = props;
  if (!agentTemplates) return null;
  return (
    <AgentsPage
      templates={agentTemplates}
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
    />
  );
}

function SkillsView(props: ViewProps) {
  if (!props.skills) return null;
  return (
    <SkillsPage
      api={props.skills}
      agentTools={props.api}
      agents={props.session.agents}
      onUnauthorized={props.onUnauthorized}
      onOpenTools={openToolsFor(props)}
    />
  );
}

function ComputerView(props: ViewProps) {
  const api = props.computer?.shared;
  if (!api) return null;
  return (
    <SharedComputerPage
      api={api}
      onUnauthorized={props.onUnauthorized}
      onOpenSharedFiles={openSharedFor(props)}
    />
  );
}

const PAGES: Record<SettingsPageId, Render> = {
  account: (props, row) => <AccountView key={row} {...props} row={row} />,
  appearance: (_props, row) => <AppearanceSettings key={row} row={row} />,
  about: (_props, row) => <AboutSettings key={row} row={row} />,
  agents: (props) => <AgentsView {...props} />,
  usage: (props) => (
    <UsagePage
      api={props.api}
      agents={props.session.agents}
      archivedAgents={props.session.archivedAgents}
      onUnauthorized={props.onUnauthorized}
      onOpenAgent={props.onOpenAgent}
    />
  ),
  skills: (props) => <SkillsView {...props} />,
  tools: (props) =>
    props.tools && (
      <ToolsPage
        api={props.tools}
        onUnauthorized={props.onUnauthorized}
        requestUrl={props.toolRequestUrl ?? ''}
      />
    ),
  connections: (props) =>
    props.connections && (
      <ConnectionsPage api={props.connections} onUnauthorized={props.onUnauthorized} />
    ),
  lessons: (props) =>
    props.brain && (
      <BrainPage
        api={props.brain}
        agents={props.session.agents}
        onUnauthorized={props.onUnauthorized}
      />
    ),
  development: (props) =>
    props.development && (
      <DevelopmentPage
        client={props.development}
        stepUp={props.auth.stepUp}
        onUnauthorized={props.onUnauthorized}
        onOpenAccount={() => props.settingsRoute.show('account')}
      />
    ),
  'shared-computer': (props) => <ComputerView {...props} />,
  'agent-guidance': (props) =>
    props.system && <SystemPage api={props.system} onUnauthorized={props.onUnauthorized} />,
  people: (props) =>
    props.admin && (
      <AdminPage
        api={props.admin}
        isAdmin={props.session.isAdmin}
        onUnauthorized={props.onUnauthorized}
      />
    ),
  license: (props) => (
    <LicensePage
      license={props.session.license ?? null}
      api={props.session.isAdmin ? props.admin?.license : undefined}
      onChanged={props.onLicenseChanged}
      onUnauthorized={props.onUnauthorized}
    />
  ),
};

/** The row the address names (`#row`), if any. */
function rowInAddress(): string | undefined {
  return window.location.hash.replace(/^#/, '') || undefined;
}

/**
 * The settings area: the grouped sidebar and the open page, when one is open and offered.
 * @param props - the app's clients, session, routes and handlers.
 * @returns the area, or null when no settings page shows.
 */
export function SettingsView(props: ViewProps) {
  const { settingsRoute } = props;
  const page = settingsRoute.page;
  if (page === undefined || !settingsShown(props)) return null;
  return (
    <div className="view">
      <SettingsShell
        pages={availableSettingsPages(props)}
        current={page}
        onNavigate={(next) => settingsRoute.show(next)}
        onChat={settingsRoute.hide}
      >
        {PAGES[page](props, rowInAddress())}
      </SettingsShell>
    </div>
  );
}
