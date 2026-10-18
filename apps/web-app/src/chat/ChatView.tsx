import type { Room } from '@magnet/api-contract';
import { useState, type ComponentProps, type ReactNode } from 'react';
import type { Agent, Api } from '../api';
import type { StepUpState } from '../auth';
import { AgentUsageSection } from '../agents/AgentUsageSection';
import { EffectiveModelSection } from '../agents/EffectiveModelSection';
import { RoutinesSection } from '../routines/RoutinesSection';
import { ModelSection, type ModelSectionProps } from '../settings/ModelSection';
import { NotificationsSection } from '../settings/NotificationsSection';
import type { StreamFactory } from '../stream';
import { AgentHeader } from './AgentHeader';
import { AgentPanel } from './AgentPanel';
import type { AgentChatLink } from './AgentMessageCard';
import { AgentRail } from './AgentRail';
import { MOBILE_QUERY } from './breakpoints';
import { Conversation } from './Conversation';
import { ComputerSection } from '../computer/ComputerSection';
import type { ComputerAccess } from '../computerApi';
import { RailDrawer } from './RailDrawer';
import { RoomPane } from './RoomPane';
import { useAgentPanel } from './useAgentPanel';
import { useMediaQuery } from './useMediaQuery';
import { useRailDrawer, type RailDrawer as RailDrawerState } from './useRailDrawer';
import { useRailState } from './useRailState';
import { CreateRoomSlot, railRooms, useRoomsControl, type RoomsControl } from './roomsControl';
import { useSelection } from './useSelection';
import { WorkingLine, workingStatuses, type WorkingStatus } from './WorkingStatus';

const DEFAULT_SCOPE = 'default';

/** Props of ChatView. */
export interface ChatViewProps {
  agents: Agent[];
  api: Api;
  stream: StreamFactory;
  newId: () => string;
  stepUp: (state: StepUpState) => Promise<void>;
  onUnauthorized: () => void;
  /** Step-up state from the redirect; the first conversation reopens that thread. */
  resume?: StepUpState;
  /** Deep-linked approval to open and focus. */
  focus?: StepUpState;
  /** Rendered at the bottom of the agent rail. */
  railFooter?: ReactNode;
  /** Called with an agent's pin after a model save, a stale conflict or a refetch. */
  onAgentChanged?: ModelSectionProps['onAgentChanged'];
  /**
   * Focus the first conversation's composer when the view mounts. One-shot: picking another agent
   * does not move focus.
   */
  focusComposer?: boolean;
  /** Whose hidden/unread rail preferences to use (the username); defaults to 'default'. */
  storageScope?: string;
  /** Opens the New agent modal; shows the '+ New agent' button at the top of the rail. */
  onNewAgent?: () => void;
  /** Opens Settings (where model providers are connected); the Overview tab's provider action uses it. */
  onOpenSettings?: () => void;
  /** Opens the Shared files view; adds a 'Shared files' rail item and a link in the agent panel. */
  onOpenSharedFiles?: () => void;
  /** Computer status and live view for the Computer tab; without it the tab says it is unavailable. */
  computer?: ComputerAccess;
  /**
   * Agent to open with the composer focused. A new nonce re-applies the request; the value present
   * at mount is ignored (the first conversation follows focusComposer instead).
   */
  openAgent?: { id: string; nonce: number };
  /** Agent that Magnet created for a new user; its empty chat greets them. */
  greetAgentId?: string;
}

interface ChatPanelProps extends ChatViewProps {
  agent: Agent;
  selection: Pick<ReturnType<typeof useSelection>, 'agent' | 'openAgentChat'>;
  panel: ReturnType<typeof useAgentPanel>;
}

/** Routines of the agent; a run's conversation opens in the agent's chat. */
function AgentRoutines({ api, selection, onUnauthorized }: ChatPanelProps) {
  const { agent, openAgentChat } = selection;
  const onOpenThread = (threadId: string): void =>
    openAgentChat({ agentId: agent.id, threadId, messageId: '' });
  return (
    <RoutinesSection
      api={api}
      agent={agent}
      onUnauthorized={onUnauthorized}
      onOpenThread={onOpenThread}
    />
  );
}

/** Overview tab: effective model, Model, 30-day usage and Notifications of the agent. */
function OverviewTab(props: ChatPanelProps) {
  const { agent, api, stream, onUnauthorized, onAgentChanged, onOpenSettings } = props;
  return (
    <>
      <EffectiveModelSection
        api={api}
        agent={agent}
        onUnauthorized={onUnauthorized}
        onOpenSettings={onOpenSettings}
      />
      <ModelSection
        key={agent.id}
        api={api}
        agent={agent}
        onUnauthorized={onUnauthorized}
        onAgentChanged={onAgentChanged}
      />
      <AgentUsageSection api={api} agent={agent} stream={stream} onUnauthorized={onUnauthorized} />
      <NotificationsSection api={api} agent={agent} onUnauthorized={onUnauthorized} />
    </>
  );
}

/** The open agent panel: Overview (Model, Usage, Notifications), Routines and Computer tabs. */
function ChatPanel(props: ChatPanelProps) {
  const { panel, agent } = props;
  return (
    <AgentPanel
      agent={agent}
      narrow={panel.narrow}
      section={panel.section ?? undefined}
      onClose={panel.close}
      tab={panel.tab}
      onTabChange={panel.setTab}
      overview={<OverviewTab {...props} />}
      routines={<AgentRoutines {...props} />}
      computer={<ComputerTab {...props} />}
    />
  );
}

function ComputerTab(props: ChatPanelProps) {
  const { panel, agent } = props;
  return (
    <ComputerSection
      access={props.computer}
      agentId={agent.id}
      handle={agent.handle}
      stream={props.stream}
      active={panel.tab === 'computer'}
      onUnauthorized={props.onUnauthorized}
      onOpenSharedFiles={thenClose(panel.close, props.onOpenSharedFiles)}
    />
  );
}

interface SelectionControl {
  agent: Agent;
  select: (id: string) => void;
}

interface RailControls {
  panel: ReturnType<typeof useAgentPanel>;
  drawer: RailDrawerState;
}

interface RailMenuArgs {
  agent: Agent;
  select: (id: string) => void;
  visible: Agent[];
  rail: ReturnType<typeof useRailState>;
}

/** Context-menu callbacks of the rail rows. */
function railActions(
  { agent, select, visible, rail }: RailMenuArgs,
  { panel, drawer }: RailControls,
) {
  return {
    onMarkRead: rail.markRead,
    onOpenDetails: (id: string, opener: HTMLElement): void => {
      select(id);
      // On phones the drawer closes and the panel hands focus back to the menu button.
      const from = drawer.release();
      if (!panel.open) panel.toggle(from ?? opener);
    },
    onHide: (id: string): void => {
      const other = visible.find((a) => a.id !== id);
      if (id === agent.id && other) select(other.id);
      rail.hide(id);
    },
  };
}

/** Visible rail agents plus the context-menu props for the rail. */
function useRailMenu(props: ChatViewProps, selection: SelectionControl, controls: RailControls) {
  const { agent, select } = selection;
  const { agents, stream, storageScope = DEFAULT_SCOPE } = props;
  const rail = useRailState({ agents, selectedId: agent.id, stream, scope: storageScope });
  const shown = agents.filter((a) => !rail.hiddenIds.has(a.id) || a.id === agent.id);
  const visible = shown.length > 0 ? shown : agents;
  return {
    agents: visible,
    unreadIds: rail.unreadIds,
    working: workingStatuses(rail.workingFor, agents),
    canHide: (id: string): boolean => visible.some((a) => a.id !== id),
    ...railActions({ agent, select, visible, rail }, controls),
  };
}

/** Wraps `action` so `close` runs first; undefined when there is no action. */
function thenClose(close: () => unknown, action?: () => void): (() => void) | undefined {
  const run = (): void => {
    close();
    action?.();
  };
  return action && run;
}

/** Rail callbacks that also close the phone drawer. */
function drawerHandlers(
  props: ChatViewProps,
  select: (id: string) => void,
  drawer: RailDrawerState,
) {
  return {
    onSelect: (id: string): void => {
      select(id);
      if (drawer.open) drawer.close();
    },
    onNewAgent:
      props.onNewAgent &&
      (() => {
        props.onNewAgent?.();
        if (drawer.open) drawer.close();
      }),
    onSharedFiles: thenClose(drawer.release, props.onOpenSharedFiles),
  };
}

/** The agent rail, the phone drawer state and the selection handler that closes the drawer. */
function useRailLayout(
  props: ChatViewProps,
  selection: SelectionControl,
  controls: RailControls,
  roomsControl: RoomsControl,
) {
  const { agent, select } = selection;
  const railMenu = useRailMenu(props, selection, controls);
  const { onSelect, onNewAgent, onSharedFiles } = drawerHandlers(props, select, controls.drawer);
  const { drawer } = controls;
  return {
    working: railMenu.working,
    rail: (
      <AgentRail
        {...railMenu}
        selectedId={roomsControl.roomId === undefined ? agent.id : ''}
        onSelect={onSelect}
        footer={props.railFooter}
        onNewAgent={onNewAgent}
        onSharedFiles={onSharedFiles}
        rooms={railRooms(roomsControl, drawer)}
      />
    ),
  };
}

/** The phone agent drawer around the rail while it is open. */
function DrawerSlot({ drawer, children }: { drawer: RailDrawerState; children: ReactNode }) {
  if (!drawer.open) return null;
  return (
    <RailDrawer label="Agents" onClose={drawer.close}>
      {children}
    </RailDrawer>
  );
}

interface ChatMainProps {
  agent: ComponentProps<typeof AgentHeader>['agent'];
  panel: ReturnType<typeof useAgentPanel>;
  drawer: RailDrawerState;
  mobile: boolean;
  /** Set while the agent works for another agent. */
  working?: WorkingStatus;
  /** Opens a message in the working agent's chat. */
  onOpenAgentChat: (link: AgentChatLink) => void;
  /** Starts a fresh thread; given once the open thread has messages. */
  onNewChat?: () => void;
  children: ReactNode;
}

/** The header of the selected agent above its conversation; on phones the header opens the drawer. */
function ChatMain(props: ChatMainProps) {
  const { agent, panel, drawer, mobile, working, onOpenAgentChat, onNewChat, children } = props;
  const onView = (status: WorkingStatus): void =>
    onOpenAgentChat({ agentId: agent.id, threadId: status.threadId, messageId: status.messageId });
  return (
    <div className="chat-main">
      <AgentHeader
        agent={agent}
        open={panel.open}
        onToggle={panel.toggle}
        onMenu={mobile ? drawer.show : undefined}
        menuOpen={drawer.open}
        onNewChat={onNewChat}
      />
      <WorkingLine status={working} onView={onView} />
      {children}
    </div>
  );
}

/** The agent panel, the phone breakpoint and the phone drawer. */
function useChatLayout(agentId: string) {
  const panel = useAgentPanel(agentId);
  const mobile = useMediaQuery(MOBILE_QUERY);
  const drawer = useRailDrawer(mobile);
  return { panel, mobile, drawer };
}

interface MainSlotProps extends ChatViewProps {
  room?: Room;
  layout: ReturnType<typeof useChatLayout>;
  selection: ReturnType<typeof useSelection>;
  working?: WorkingStatus;
}

/** The selected agent's header and conversation. */
function AgentSlot(props: MainSlotProps) {
  const { layout, selection, working } = props;
  const { agent, selected, openAgentChat } = selection;
  const [hasMessages, setHasMessages] = useState(false);
  const key = `${agent.id}:${String(selected.reopen?.nonce ?? 0)}:${String(selection.freshNonce)}`;
  return (
    <ChatMain
      {...layout}
      agent={agent}
      working={working}
      onOpenAgentChat={openAgentChat}
      onNewChat={hasMessages ? selection.newChat : undefined}
    >
      <Conversation
        key={key}
        {...props}
        {...selected}
        onOpenAgentChat={openAgentChat}
        onHasMessages={setHasMessages}
      />
    </ChatMain>
  );
}

/** The open room, or the selected agent's header and conversation. */
function MainSlot(props: MainSlotProps) {
  const { room, layout, selection } = props;
  if (!room) return <AgentSlot {...props} />;
  return (
    <RoomPane
      key={room.id}
      {...props}
      room={room}
      agent={selection.agent}
      mobile={layout.mobile}
      drawer={layout.drawer}
      focusComposer
    />
  );
}

/**
 * Agent rail, a header and the conversation of the selected agent or room, plus an optional agent
 * panel. Each selection starts a new thread; the panel stays open and follows the selected agent.
 * Under 640px the rail lives in a left drawer that the header's menu button opens.
 * @param props - agents (default first), backend, stream, id generator and unauthorized handler.
 * @returns the chat layout.
 */
export function ChatView(props: ChatViewProps) {
  const selection = useSelection(props);
  const layout = useChatLayout(selection.agent.id);
  const rooms = useRoomsControl(props, selection.roomId, selection.selectRoom);
  const { rail, working } = useRailLayout(props, selection, layout, rooms.control);
  const { room } = rooms;
  const panelOpen = layout.panel.open && !room;
  return (
    <div className={panelOpen ? 'chat chat-panel-open' : 'chat'}>
      {!layout.mobile && rail}
      <MainSlot
        {...props}
        room={room}
        layout={layout}
        selection={selection}
        working={working[selection.agent.id]}
      />
      <DrawerSlot drawer={layout.drawer}>{rail}</DrawerSlot>
      {panelOpen && (
        <ChatPanel {...props} panel={layout.panel} agent={selection.agent} selection={selection} />
      )}
      <CreateRoomSlot {...props} {...rooms} />
    </div>
  );
}
