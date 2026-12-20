import { useState } from 'react';
import type { Room } from '@magnet/api-contract';
import type { Agent, Api } from '../api';
import { isUnauthorized } from '../api';
import { conflictRoom } from '../roomsApi';
import { ConfirmDeleteDialog } from './ConfirmDeleteDialog';
import { CreateRoomDialog } from './CreateRoomDialog';
import { MAX_ROOM_MEMBERS } from './roomMembersModel';
import { firstRoomLabel, firstRoomPreset, type RoomPreset } from './roomPreset';
import type { RoomHint } from './teammateNudgeSlot';
import { RenameRoomDialog } from './RenameRoomDialog';
import { ThreadSkeleton } from './ThreadSkeleton';
import { RAIL_DRAWER_ID, type RailDrawer as RailDrawerState } from './useRailDrawer';
import { ARCHIVE_CONFLICT_TEXT, archiveFailureText } from './roomAnnouncement';
import { useRooms, type RoomList } from './useRooms';

export interface RoomsProps {
  agents: Agent[];
  defaultAgentId?: string;
  api: Api;
  onUnauthorized: () => void;
}

export interface RoomsControl {
  list: RoomList;
  roomId?: string;
  selectRoom: (id: string | undefined) => void;
  onNewRoom: () => void;
  onToggleArchive: (room: Room) => void;
  archiveNotice: string;
  renaming?: Room;
  onAskRename: (room: Room) => void;
  closeRename: () => void;
  deleting?: Room;
  onAskDelete: (room: Room) => void;
  closeDelete: () => void;
}

interface ArchiveHooks {
  replace: (room: Room) => void;
  setNotice: (text: string) => void;
  onUnauthorized: () => void;
}

function archiveFailed(hooks: ArchiveHooks, archived: boolean, error: unknown): void {
  const fresh = conflictRoom(error);
  if (fresh) hooks.replace(fresh);
  if (isUnauthorized(error)) hooks.onUnauthorized();
  hooks.setNotice(fresh ? ARCHIVE_CONFLICT_TEXT : archiveFailureText(archived));
}

function toggleArchive(api: Api, hooks: ArchiveHooks): (room: Room) => void {
  return (room) => {
    const archived = room.archived_at !== null;
    hooks.setNotice('');
    Promise.resolve()
      .then(() => api.updateRoom(room.id, room.version, { archived: !archived }))
      .then(hooks.replace, (error: unknown) => archiveFailed(hooks, archived, error));
  };
}

function useArchiveToggle(api: Api, replace: (room: Room) => void, onUnauthorized: () => void) {
  const [archiveNotice, setNotice] = useState('');
  const onToggleArchive = toggleArchive(api, { replace, setNotice, onUnauthorized });
  return { archiveNotice, onToggleArchive };
}

function useRenaming() {
  const [renaming, setRenaming] = useState<Room | undefined>(undefined);
  return { renaming, onAskRename: setRenaming, closeRename: () => setRenaming(undefined) };
}

function useCreating() {
  const [creating, setCreating] = useState(false);
  const [draft, setDraft] = useState<RoomPreset | undefined>(undefined);
  const reopen = (resumed: RoomPreset): void => {
    setDraft(resumed);
    setCreating(true);
  };
  const open = (): void => {
    setDraft(undefined);
    setCreating(true);
  };
  return { open, slot: { creating, draft, reopen, close: () => setCreating(false) } };
}

export function useRoomsControl(
  props: RoomsProps,
  roomId: string | undefined,
  selectRoom: RoomsControl['selectRoom'],
) {
  const { api, onUnauthorized } = props;
  const list = useRooms(api, onUnauthorized);
  const create = useCreating();
  const [deleting, setDeleting] = useState<Room | undefined>(undefined);
  const { archiveNotice, onToggleArchive } = useArchiveToggle(api, list.replace, onUnauthorized);
  const control: RoomsControl = {
    list,
    roomId,
    selectRoom,
    onNewRoom: create.open,
    onToggleArchive,
    archiveNotice,
    ...useRenaming(),
    deleting,
    onAskDelete: setDeleting,
    closeDelete: () => setDeleting(undefined),
  };
  const room = list.rooms.find((candidate) => candidate.id === roomId);
  return { control, room, roomHint: roomHintOf(control, props.agents), ...create.slot };
}

export function roomHintOf(control: RoomsControl, agents: Agent[]): RoomHint | undefined {
  const { list, onNewRoom } = control;
  const preset = list.loaded ? firstRoomPreset(agents, list.rooms) : undefined;
  return preset && { label: firstRoomLabel(preset, agents), onNewRoom };
}

export function railRooms(control: RoomsControl, drawer: RailDrawerState, agents: Agent[] = []) {
  const { list, roomId, selectRoom, onNewRoom, onToggleArchive } = control;
  const notice = control.archiveNotice;
  return {
    rooms: list.rooms,
    firstRoomLabel: roomHintOf(control, agents)?.label,
    selectedRoomId: roomId,
    onSelect: (id: string): void => {
      selectRoom(id);
      if (drawer.open) drawer.close();
    },
    onNewRoom: (): void => {
      if (drawer.open) drawer.release();
      onNewRoom();
    },
    onToggleArchive,
    onRename: (room: Room): void => {
      if (drawer.open) drawer.release();
      control.onAskRename(room);
    },
    onDelete: control.onAskDelete,
    notice,
  };
}

function MenuIcon() {
  return (
    <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" focusable="false">
      <path d="M2 4h12M2 8h12M2 12h12" stroke="currentColor" strokeWidth="1.5" fill="none" />
    </svg>
  );
}

function RestoringHeader({ drawer }: { drawer: RailDrawerState }) {
  return (
    <header className="chat-header">
      <button
        type="button"
        className="chat-header-menu"
        data-rail-drawer-trigger=""
        aria-label="Open agent list"
        aria-haspopup="dialog"
        aria-expanded={drawer.open}
        aria-controls={RAIL_DRAWER_ID}
        onClick={(e) => drawer.show(e.currentTarget)}
      >
        <MenuIcon />
      </button>
    </header>
  );
}

export function RestoringRoom({ mobile, drawer }: { mobile: boolean; drawer: RailDrawerState }) {
  return (
    <div className="chat-main">
      {mobile && <RestoringHeader drawer={drawer} />}
      <ThreadSkeleton />
    </div>
  );
}

interface CreateSlotProps extends RoomsProps {
  onNewAgent?: () => void;
  onNewAgentThen?: (onCreated: (agent: Agent) => void) => void;
  control: RoomsControl;
  creating: boolean;
  draft?: RoomPreset;
  reopen?: (draft: RoomPreset) => void;
  close: () => void;
}

function newAgentFrom(props: CreateSlotProps): ((draft: RoomPreset) => void) | undefined {
  const { onNewAgent, onNewAgentThen, reopen, agents } = props;
  if (!onNewAgentThen || !reopen) return onNewAgent;
  const live = agents.filter((agent) => agent.status !== 'archived').map((agent) => agent.id);
  return (draft) =>
    onNewAgentThen((agent) => {
      const ids = [...new Set([...draft.agentIds, ...live, agent.id])];
      reopen({ ...draft, agentIds: ids.slice(0, MAX_ROOM_MEMBERS) });
    });
}

export function CreateRoomSlot(props: CreateSlotProps) {
  const { control, creating, close, api, agents, defaultAgentId, onUnauthorized, draft } = props;
  if (!creating) return null;
  const onCreated = (created: Room): void => {
    control.list.add(created);
    control.selectRoom(created.id);
    close();
  };
  return (
    <CreateRoomDialog
      api={api}
      agents={agents}
      defaultAgentId={defaultAgentId}
      preset={
        draft ?? (control.list.loaded ? firstRoomPreset(agents, control.list.rooms) : undefined)
      }
      onNewAgent={newAgentFrom(props)}
      onUnauthorized={onUnauthorized}
      onClose={close}
      onCreated={onCreated}
    />
  );
}

function focusRoomRow(roomId: string): void {
  window.setTimeout(() => {
    document.querySelector<HTMLElement>(`[data-room-id="${CSS.escape(roomId)}"]`)?.focus();
  }, 0);
}

export function RenameRoomSlot(props: RoomsProps & { control: RoomsControl }) {
  const { control, api, onUnauthorized } = props;
  const target = control.renaming;
  const room = control.list.rooms.find((candidate) => candidate.id === target?.id);
  if (!target || !room) return null;
  const close = (): void => {
    control.closeRename();
    focusRoomRow(room.id);
  };
  return (
    <RenameRoomDialog
      room={room}
      api={api}
      onUnauthorized={onUnauthorized}
      onClose={close}
      onRenamed={(renamed) => {
        control.list.replace(renamed);
        close();
      }}
      onConflict={control.list.replace}
    />
  );
}

export function DeleteRoomSlot(props: RoomsProps & { control: RoomsControl }) {
  const { control, api, onUnauthorized } = props;
  const room = control.deleting;
  if (!room) return null;
  const onDeleted = (): void => {
    if (control.roomId === room.id) control.selectRoom(undefined);
    control.list.remove(room.id);
    control.closeDelete();
  };
  return (
    <ConfirmDeleteDialog
      title="Delete room"
      name={room.title}
      description="This permanently deletes the room, its messages and members. This cannot be undone."
      confirmLabel="Delete room"
      remove={() => api.deleteRoom(room.id)}
      onUnauthorized={onUnauthorized}
      onClose={control.closeDelete}
      onDeleted={onDeleted}
    />
  );
}

export function RoomDialogs(props: CreateSlotProps) {
  return (
    <>
      <CreateRoomSlot {...props} />
      <RenameRoomSlot {...props} />
      <DeleteRoomSlot {...props} />
    </>
  );
}
