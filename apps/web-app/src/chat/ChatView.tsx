import type { Room } from '@magnet/api-contract';
import { useState, type ComponentProps, type ReactNode } from 'react';
import type { Agent, Api } from '../api';
import type { StepUpState } from '../auth';
import type { ModelSectionProps } from '../settings/ModelSection';
import type { StreamFactory } from '../stream';
import { AgentHeader } from './AgentHeader';
import type { AgentChatLink } from './AgentMessageCard';
import { AgentRail } from './AgentRail';
import { AgentDialogs, useAgentLifecycle, type AgentLifecycle } from './agentLifecycle';
import { MOBILE_QUERY } from './breakpoints';
import { ChatPanel, thenClose, type PanelConnections } from './ChatPanelSlot';
import { Conversation } from './Conversation';
import type { ComputerAccess } from '../computerApi';
import { RailDrawer } from './RailDrawer';
import { useQuickSwitcherControl } from './quickSwitcherSlot';
import { RoomPane } from './RoomPane';
import { useAgentPanel } from './useAgentPanel';
import { useMediaQuery } from './useMediaQuery';
import { useRailDrawer, type RailDrawer as RailDrawerState } from './useRailDrawer';
import { loadIds } from './railPrefs';
import { useRailState } from './useRailState';
import { usePruneArchivedHidden, useUnhideOpened } from './useRailUnhide';
import { RoomDialogs, railRooms, useRoomsControl, type RoomsControl } from './roomsControl';
import { useSelection } from './useSelection';
import { WorkingLine, workingStatuses, type WorkingStatus } from './WorkingStatus';

const DEFAULT_SCOPE = 'default';

/** Props of ChatView. */
export interface ChatViewProps extends PanelConnections {
  agents: Agent[];
  /** Archived agents: listed under ARCHIVED in the rail; they can be unarchived or deleted. */
  archivedAgents?: Agent[];
  /** The user's first agent, which can be neither archived nor deleted. */
  defaultAgentId?: string;
  /** Files an agent the server returned (after archive or unarchive); enables the lifecycle UI. */
  onAgentPlaced?: (agent: Agent) => void;
  /** Drops a permanently deleted agent; enables the lifecycle UI. */
  onAgentRemoved?: (id: string) => void;
  onDefaultChanged?: (agentId: string) => void;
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
  /** Called with the agent the server returned after a profile save or a profile conflict. */
  onAgentSaved?: (agent: Agent) => void;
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
  /** Opens the Computer page; the agent panel's Computer tab links to it. */
  onOpenComputer?: () => void;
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
  /** Present when the session can archive and delete agents. */
  lifecycle?: AgentLifecycle;
}

/** Archive, Unarchive, Rename and Delete of the rail menu; the dialogs first close the phone drawer. */
function lifecycleHandlers(lifecycle: AgentLifecycle | undefined, drawer: RailDrawerState) {
  if (!lifecycle) return {};
  const askAfterDrawer =
    (ask: (id: string) => void) =>
    (id: string): void => {
      if (drawer.open) drawer.release();
      ask(id);
    };
  return {
    onArchive: lifecycle.archive,
    onUnarchive: lifecycle.unarchive,
    onRename: askAfterDrawer(lifecycle.askRename),
    onDelete: askAfterDrawer(lifecycle.askDelete),
  };
}

/** Context-menu callbacks of the rail rows. */
function railActions(
  { agent, select, visible, rail, lifecycle }: RailMenuArgs,
  { panel, drawer }: RailControls,
) {
  return {
    ...lifecycleHandlers(lifecycle, drawer),
    onMarkRead: rail.markRead,
    onOpenDetails: (id: string, opener: HTMLElement): void => {
      select(id);
      // On phones the drawer closes and the panel hands focus back to the menu button.
      const from = drawer.release();
      if (!panel.open) panel.toggle(from ?? opener);
    },
    onEditProfile: (id: string, opener: HTMLElement): void => {
      select(id);
      const from = drawer.release();
      panel.show(from ?? opener, 'profile');
    },
    onUnhide: rail.unhide,
    onHide: (id: string): void => {
      const other = visible.find((a) => a.id !== id);
      if (id === agent.id && other) select(other.id);
      rail.hide(id);
    },
  };
}

/** Visible rail agents plus the context-menu props for the rail. */
function useRailMenu(
  props: ChatViewProps,
  selection: SelectionControl,
  controls: RailControls,
  lifecycle?: AgentLifecycle,
) {
  const { agent, select } = selection;
  const { agents, stream, storageScope = DEFAULT_SCOPE } = props;
  const rail = useRailState({ agents, selectedId: agent.id, stream, scope: storageScope });
  useUnhideOpened(props.openAgent, rail.unhide);
  usePruneArchivedHidden(props.archivedAgents, rail.hiddenIds, rail.unhide);
  const shown = agents.filter((a) => !rail.hiddenIds.has(a.id));
  const visible = shown.length > 0 ? shown : agents;
  return {
    railState: rail,
    agents: visible,
    hiddenAgents: agents.filter((a) => rail.hiddenIds.has(a.id) && !visible.includes(a)),
    hiddenIds: rail.hiddenIds,
    unreadIds: rail.unreadIds,
    working: workingStatuses(rail.workingFor, agents),
    canHide: (id: string): boolean => visible.some((a) => a.id !== id),
    ...railActions({ agent, select, visible, rail, lifecycle }, controls),
  };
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

interface RailNodeArgs {
  props: ChatViewProps;
  selection: SelectionControl;
  rooms: RoomsControl;
  drawer: RailDrawerState;
  menu: Omit<ReturnType<typeof useRailMenu>, 'railState'>;
  jump: ReturnType<typeof useQuickSwitcherControl>;
}

function railNode({ props, selection, rooms, drawer, menu, jump }: RailNodeArgs): ReactNode {
  return (
    <AgentRail
      {...menu}
      {...drawerHandlers(props, selection.select, drawer)}
      archivedAgents={props.archivedAgents}
      defaultAgentId={props.defaultAgentId}
      selectedId={rooms.roomId === undefined ? selection.agent.id : ''}
      footer={props.railFooter}
      onJumpTo={jump.onJumpTo}
      jumpOpen={jump.jumpOpen}
      rooms={railRooms(rooms, drawer)}
    />
  );
}

/** The agent rail, the quick switcher and the selection handlers that close the phone drawer. */
function useRailLayout(
  props: ChatViewProps,
  selection: SelectionControl,
  controls: RailControls,
  rooms: RoomsControl,
  lifecycle?: AgentLifecycle,
) {
  const { drawer } = controls;
  const { railState: rail, ...menu } = useRailMenu(props, selection, controls, lifecycle);
  const { working } = menu;
  const jump = useQuickSwitcherControl({ props, selection, rooms, rail, working, drawer });
  return {
    working,
    unreadIds: menu.unreadIds,
    switcher: jump.node,
    rail: railNode({ props, selection, rooms, drawer, menu, jump }),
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
  /** Agents with unread replies; their member rows in a room show a dot. */
  unreadIds?: ReadonlySet<string>;
  /** A room the Platform returned after a lead change. */
  onRoomChange?: (room: Room) => void;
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
      onOpenAgent={selection.select}
      onOpenAgentChat={selection.openAgentChat}
      focusComposer
    />
  );
}

/** The selection, the layout, the rooms and the rail that ChatView puts together. */
function useChatParts(props: ChatViewProps) {
  // Read once: only the initial selection needs it; the rail tracks later changes.
  const scope = props.storageScope ?? DEFAULT_SCOPE;
  const [hiddenIds] = useState(() => new Set(loadIds('hidden', scope)));
  const selection = useSelection({ ...props, hiddenIds });
  const layout = useChatLayout(selection.agent.id);
  const rooms = useRoomsControl(props, selection.roomId, selection.selectRoom);
  const all = useAgentLifecycle(props, selection);
  const lifecycle = props.onAgentPlaced && props.onAgentRemoved ? all : undefined;
  const railLayout = useRailLayout(props, selection, layout, rooms.control, lifecycle);
  return { selection, layout, rooms, lifecycle, ...railLayout };
}

type PanelSlotArgs = {
  props: ChatViewProps;
  selection: ReturnType<typeof useSelection>;
  lifecycle?: AgentLifecycle;
  panel: ComponentProps<typeof ChatPanel>['panel'];
};

function PanelSlot({ props, selection, lifecycle, panel }: PanelSlotArgs) {
  return <ChatPanel {...props} {...{ selection, lifecycle, panel }} agent={selection.agent} />;
}

/**
 * Agent rail, a header and the conversation of the selected agent or room, plus an optional agent
 * panel. Each selection starts a new thread; the panel stays open and follows the selected agent.
 * Under 640px the rail lives in a left drawer that the header's menu button opens.
 * @param props - agents (default first), backend, stream, id generator and unauthorized handler.
 * @returns the chat layout.
 */
export function ChatView(props: ChatViewProps) {
  const parts = useChatParts(props);
  const { selection, layout, rooms, rail, working, switcher, unreadIds, lifecycle } = parts;
  const panelOpen = layout.panel.open && !rooms.room;
  return (
    <div className={panelOpen ? 'chat chat-panel-open' : 'chat'}>
      {!layout.mobile && rail}
      <MainSlot
        {...props}
        room={rooms.room}
        {...{ layout, selection, unreadIds }}
        working={working[selection.agent.id]}
        onRoomChange={rooms.control.list.replace}
      />
      <DrawerSlot drawer={layout.drawer}>{rail}</DrawerSlot>
      {panelOpen && <PanelSlot {...{ props, selection, lifecycle, panel: layout.panel }} />}
      <RoomDialogs {...props} {...rooms} />
      {lifecycle && <AgentDialogs lifecycle={lifecycle} {...props} />}
      {switcher}
    </div>
  );
}
