import type { Room } from '@magnet/api-contract';
import { useState, type ComponentProps, type ReactNode } from 'react';
import type { Agent, Api } from '../api';
import { CurrentAgentProvider } from '../agentOpener';
import type { StepUpState } from '../auth';
import type { ReopenTarget } from './useChat';
import type { ModelSectionProps } from '../settings/ModelSection';
import type { StreamFactory } from '../stream';
import { AgentHeader } from './AgentHeader';
import type { AgentChatLink } from './AgentMessageCard';
import { AgentRail } from './AgentRail';
import { AgentDialogs, useAgentLifecycle, type AgentLifecycle } from './agentLifecycle';
import { MOBILE_QUERY } from './breakpoints';
import { ChatPanel, thenClose, type PanelConnections } from './ChatPanelSlot';
import { Conversation, type ConversationProps } from './Conversation';
import type { ComputerAccess } from '../computerApi';
import { RailDrawer } from './RailDrawer';
import { useQuickSwitcherControl } from './quickSwitcherSlot';
import { RoomPane, type RoomPaneProps } from './RoomPane';
import { strayFileDrop } from './strayFileDrop';
import { useAgentPanel } from './useAgentPanel';
import { useMediaQuery } from './useMediaQuery';
import { useRailDrawer, type RailDrawer as RailDrawerState } from './useRailDrawer';
import { loadIds } from './railPrefs';
import { useRailState } from './useRailState';
import { useRailSectionWiring } from './railSectionViews';
import { pickingSelection, railActions } from './railActions';
import { usePruneArchivedHidden, useUnhideOpened } from './useRailUnhide';
import {
  RestoringRoom,
  RoomDialogs,
  railRooms,
  useRoomsControl,
  type RoomsControl,
} from './roomsControl';
import { useRestoreRoom } from './useRestoreRoom';
import { railSelection, useSelection } from './useSelection';
import type { AgentMarkState } from './AgentMark';
import { WorkingLine, workingStatuses, type WorkingStatus } from './WorkingStatus';

const DEFAULT_SCOPE = 'default';

/** Props of ChatView. */
export interface ChatViewProps extends PanelConnections, Pick<ConversationProps, 'onNewAgentFrom'> {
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
  /** Opens the New agent modal and hands the created agent to `onCreated` (a room's "New agent"). */
  onNewAgentThen?: (onCreated: (agent: Agent) => void) => void;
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
  openAgent?: { id: string; nonce: number; link?: ReopenTarget };
  /** Agent that Magnet created for a new user; its empty chat greets them. */
  greetAgentId?: string;
}

interface SelectionControl {
  agent: Agent;
  roomId?: string;
  select: (id: string) => void;
}

interface RailControls {
  panel: ReturnType<typeof useAgentPanel>;
  drawer: RailDrawerState;
}

/** Hidden and unread state of the rail, with its unhide rules and the selection it picks with. */
function useRailPrefs(props: ChatViewProps, selection: SelectionControl) {
  const { agents, stream, storageScope: scope = DEFAULT_SCOPE } = props;
  const selectedId = selection.agent.id;
  const inRoom = selection.roomId !== undefined;
  const rail = useRailState({ agents, selectedId, inRoom, stream, scope });
  useUnhideOpened(props.openAgent, rail.unhide);
  usePruneArchivedHidden(props.archivedAgents, rail.hiddenIds, rail.unhide);
  return { ...rail, picking: pickingSelection(selection, rail.dismissBlocked) };
}

/** Visible rail agents plus the context-menu props for the rail. */
function useRailMenu(
  props: ChatViewProps,
  selection: SelectionControl,
  controls: RailControls,
  lifecycle?: AgentLifecycle,
) {
  const { agents, storageScope = DEFAULT_SCOPE } = props;
  const rail = useRailPrefs(props, selection);
  const { visible, ...grouping } = useRailSectionWiring(
    storageScope,
    props,
    rail.hiddenIds,
    controls.drawer,
  );
  return {
    railState: rail,
    ...grouping,
    hiddenIds: rail.hiddenIds,
    unreadIds: rail.unreadIds,
    working: workingStatuses(rail.workingFor, agents),
    activity: rail.activity,
    canHide: (id: string): boolean => visible.some((a) => a.id !== id),
    ...railActions({ ...rail.picking, visible, rail, lifecycle }, controls),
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
  menu: Omit<ReturnType<typeof useRailMenu>, 'railState' | 'sectionDialog'>;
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
      rooms={{ ...railRooms(rooms, drawer, props.agents), nudgeScope: props.storageScope }}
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
  const {
    railState: rail,
    sectionDialog,
    ...menu
  } = useRailMenu(props, selection, controls, lifecycle);
  const { working, activity } = menu;
  const { picking } = rail;
  const jump = useQuickSwitcherControl({ props, selection: picking, rooms, rail, working, drawer });
  return {
    working,
    activity,
    sectionDialog,
    roomRail: { unreadIds: menu.unreadIds, delegates: rail },
    switcher: jump.node,
    rail: railNode({ props, selection: picking, rooms, drawer, menu, jump }),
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
  /** What the agent is doing; moves the avatar in the phone header. */
  markState?: AgentMarkState;
  /** Opens a message in the working agent's chat. */
  onOpenAgentChat: (link: AgentChatLink) => void;
  /** Starts a fresh thread; given once the open thread has messages. */
  onNewChat?: () => void;
  children: ReactNode;
}

/** The header of the selected agent above its conversation; on phones the header opens the drawer. */
function ChatMain(props: ChatMainProps) {
  const { agent, panel, drawer, mobile, working, markState, onOpenAgentChat, onNewChat } = props;
  const { children } = props;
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
        state={markState}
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

interface MainSlotProps extends ChatViewProps, Pick<RoomPaneProps, 'delegates'> {
  room?: Room;
  layout: ReturnType<typeof useChatLayout>;
  selection: ReturnType<typeof useSelection>;
  working?: WorkingStatus;
  /** What the selected agent is doing. */
  markState?: AgentMarkState;
  /** Agents with unread replies; their member rows in a room show a dot. */
  unreadIds?: ReadonlySet<string>;
  /** A room the Platform returned after a lead change. */
  onRoomChange?: (room: Room) => void;
}

/** Remounts the conversation when the agent changes or the user reopens or starts a fresh thread. */
function conversationKey({ agent, selected, freshNonce }: ReturnType<typeof useSelection>) {
  return `${agent.id}:${String(selected.reopen?.nonce ?? 0)}:${String(freshNonce)}`;
}

/** The selected agent's header and conversation. */
function AgentSlot(props: MainSlotProps) {
  const { layout, selection, working } = props;
  const { agent, openAgentChat } = selection;
  const [hasMessages, setHasMessages] = useState(false);
  return (
    <ChatMain
      {...layout}
      agent={agent}
      working={working}
      markState={props.markState}
      onOpenAgentChat={openAgentChat}
      onNewChat={hasMessages ? selection.newChat : undefined}
    >
      <CurrentAgentProvider value={agent.id}>
        <Conversation
          key={conversationKey(selection)}
          {...props}
          {...selection.selected}
          onOpenAgentChat={openAgentChat}
          onHasMessages={setHasMessages}
        />
      </CurrentAgentProvider>
    </ChatMain>
  );
}

/** A placeholder while the remembered room is checked, then the room or the agent's chat. */
function MainSlot(props: MainSlotProps) {
  const { room, layout, selection } = props;
  if (selection.pendingRoomId !== undefined) return <RestoringRoom {...layout} />;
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
  const selection = useSelection({ ...props, hiddenIds, storageScope: scope });
  const layout = useChatLayout(selection.agent.id);
  const rooms = useRoomsControl(props, selection.roomId, selection.selectRoom);
  useRestoreRoom({ ...props, storageScope: scope }, selection, rooms.control.list.add);
  const all = useAgentLifecycle(props, selection);
  const lifecycle = props.onAgentPlaced && props.onAgentRemoved ? all : undefined;
  const shown = railSelection(selection);
  const railLayout = useRailLayout(props, shown, layout, rooms.control, lifecycle);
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
  const { selection, layout, rooms, rail, working, switcher, roomRail } = parts;
  const { lifecycle, sectionDialog } = parts;
  const panelOpen = layout.panel.open && !rooms.room && selection.pendingRoomId === undefined;
  return (
    <div className={panelOpen ? 'chat chat-panel-open' : 'chat'} {...strayFileDrop}>
      {!layout.mobile && rail}
      <MainSlot
        {...props}
        room={rooms.room}
        {...{ layout, selection, ...roomRail }}
        working={working[selection.agent.id]}
        markState={parts.activity[selection.agent.id]}
        onRoomChange={rooms.control.list.replace}
      />
      <DrawerSlot drawer={layout.drawer}>{rail}</DrawerSlot>
      {panelOpen && <PanelSlot {...{ props, selection, lifecycle, panel: layout.panel }} />}
      <RoomDialogs {...props} {...rooms} />
      {lifecycle && <AgentDialogs lifecycle={lifecycle} {...props} />}
      {sectionDialog}
      {switcher}
    </div>
  );
}
