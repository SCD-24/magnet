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
import { ChatPanel, thenClose, type PanelConnections } from './ChatPanelSlot';
import { Conversation, type ConversationProps } from './Conversation';
import type { ComputerAccess } from '../computerApi';
import { RailDrawer } from './RailDrawer';
import { useQuickSwitcherControl } from './quickSwitcherSlot';
import { RoomPane, type RoomPaneProps } from './RoomPane';
import { strayFileDrop } from './strayFileDrop';
import { useAgentPanel, type AgentPanelSection } from './useAgentPanel';
import { useChatLayout } from './useChatLayout';
import type { RailDrawer as RailDrawerState } from './useRailDrawer';
import { loadIds } from './railPrefs';
import { useRailState } from './useRailState';
import { useRailSectionWiring } from './railSectionViews';
import { pickingSelection, railActions } from './railActions';
import { usePruneArchivedHidden, useUnhideOpened } from './useRailUnhide';
import { useOpenSection } from './useOpenSection';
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
import { ColumnResizeHandle } from '../layout/ColumnResizeHandle';
import { useChatColumns } from '../layout/useResizableColumns';

const DEFAULT_SCOPE = 'default';

export interface ChatViewProps extends PanelConnections, Pick<ConversationProps, 'onNewAgentFrom'> {
  agents: Agent[];
  archivedAgents?: Agent[];
  defaultAgentId?: string;
  onAgentPlaced?: (agent: Agent) => void;
  onAgentRemoved?: (id: string) => void;
  onDefaultChanged?: (agentId: string) => void;
  api: Api;
  stream: StreamFactory;
  newId: () => string;
  stepUp: (state: StepUpState) => Promise<void>;
  onUnauthorized: () => void;
  resume?: StepUpState;
  focus?: StepUpState;
  railFooter?: ReactNode;
  onAgentChanged?: ModelSectionProps['onAgentChanged'];
  onAgentSaved?: (agent: Agent) => void;
  focusComposer?: boolean;
  storageScope?: string;
  onNewAgent?: () => void;
  onNewAgentThen?: (onCreated: (agent: Agent) => void) => void;
  onOpenSettings?: () => void;
  onOpenSharedFiles?: () => void;
  onOpenComputer?: () => void;
  computer?: ComputerAccess;
  openAgent?: { id: string; nonce: number; link?: ReopenTarget; section?: AgentPanelSection };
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

function useRailPrefs(props: ChatViewProps, selection: SelectionControl) {
  const { agents, stream, storageScope: scope = DEFAULT_SCOPE } = props;
  const selectedId = selection.agent.id;
  const inRoom = selection.roomId !== undefined;
  const rail = useRailState({ agents, selectedId, inRoom, stream, scope });
  useUnhideOpened(props.openAgent, rail.unhide);
  usePruneArchivedHidden(props.archivedAgents, rail.hiddenIds, rail.unhide);
  return { ...rail, picking: pickingSelection(selection, rail.dismissBlocked) };
}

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
  working?: WorkingStatus;
  markState?: AgentMarkState;
  onOpenAgentChat: (link: AgentChatLink) => void;
  onNewChat?: () => void;
  children: ReactNode;
}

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

interface MainSlotProps
  extends ChatViewProps, Pick<RoomPaneProps & ConversationProps, 'delegates' | 'roomHint'> {
  room?: Room;
  layout: ReturnType<typeof useChatLayout>;
  selection: ReturnType<typeof useSelection>;
  working?: WorkingStatus;
  markState?: AgentMarkState;
  unreadIds?: ReadonlySet<string>;
  onRoomChange?: (room: Room) => void;
}

function conversationKey({ agent, selected, freshNonce }: ReturnType<typeof useSelection>) {
  return `${agent.id}:${String(selected.reopen?.nonce ?? 0)}:${String(freshNonce)}`;
}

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

function useChatParts(props: ChatViewProps) {
  const scope = props.storageScope ?? DEFAULT_SCOPE;
  const [hiddenIds] = useState(() => new Set(loadIds('hidden', scope)));
  const selection = useSelection({ ...props, hiddenIds, storageScope: scope });
  const layout = useChatLayout(selection.agent.id);
  useOpenSection(props.openAgent, layout.panel);
  const rooms = useRoomsControl(props, selection.roomId, selection.selectRoom);
  useRestoreRoom({ ...props, storageScope: scope }, selection, rooms.control.list.add);
  const all = useAgentLifecycle(props, selection);
  const lifecycle = props.onAgentPlaced && props.onAgentRemoved ? all : undefined;
  const shown = railSelection(selection);
  const railLayout = useRailLayout(props, shown, layout, rooms.control, lifecycle);
  const roomRail = { ...railLayout.roomRail, roomHint: rooms.roomHint };
  return { selection, layout, rooms, lifecycle, ...railLayout, roomRail };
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

export function ChatView(props: ChatViewProps) {
  const parts = useChatParts(props);
  const { selection, layout, rooms, rail, working, switcher, roomRail } = parts;
  const { lifecycle, sectionDialog } = parts;
  const panelOpen = layout.panel.open && !rooms.room && selection.pendingRoomId === undefined;
  const resizable = !layout.narrow;
  const columns = useChatColumns({
    scope: props.storageScope ?? DEFAULT_SCOPE,
    panelOpen,
    active: resizable,
  });
  return (
    <div
      ref={columns.containerRef}
      className={panelOpen ? 'chat chat-panel-open' : 'chat'}
      style={columns.style}
      data-resizing={columns.resizing ? 'true' : undefined}
      {...strayFileDrop}
    >
      {!layout.mobile && rail}
      {resizable && (
        <ColumnResizeHandle
          edge="left"
          label="Resize agents and rooms sidebar"
          offsetCssVar="--rail-width"
          onDragStateChange={columns.setResizing}
          {...columns.rail}
        />
      )}
      <MainSlot
        {...props}
        room={rooms.room}
        {...{ layout, selection, ...roomRail }}
        working={working[selection.agent.id]}
        markState={parts.activity[selection.agent.id]}
        onRoomChange={rooms.control.list.replace}
      />
      <DrawerSlot drawer={layout.drawer}>{rail}</DrawerSlot>
      {panelOpen && resizable && (
        <ColumnResizeHandle
          edge="right"
          label="Resize agent details panel"
          offsetCssVar="--agent-panel-width"
          onDragStateChange={columns.setResizing}
          {...columns.panel}
        />
      )}
      {panelOpen && <PanelSlot {...{ props, selection, lifecycle, panel: layout.panel }} />}
      <RoomDialogs {...props} {...rooms} />
      {lifecycle && <AgentDialogs lifecycle={lifecycle} {...props} />}
      {sectionDialog}
      {switcher}
    </div>
  );
}
