import { useState } from 'react';
import type { Room } from '@magnet/api-contract';
import type { Agent, Api } from '../api';
import { isUnauthorized } from '../api';
import { conflictRoom } from '../roomsApi';
import { ConfirmDeleteDialog } from './ConfirmDeleteDialog';
import { CreateRoomDialog } from './CreateRoomDialog';
import type { RailDrawer as RailDrawerState } from './useRailDrawer';
import { ARCHIVE_CONFLICT_TEXT, archiveFailureText } from './roomAnnouncement';
import { useRooms, type RoomList } from './useRooms';

/** The slice of ChatViewProps the rooms controls use. */
export interface RoomsProps {
  agents: Agent[];
  /** The user's default agent: the create dialog's preselected lead. */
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
  /** Failure of the last archive or unarchive, empty when there is none. */
  archiveNotice: string;
  /** Room awaiting delete confirmation, if any. */
  deleting?: Room;
  onAskDelete: (room: Room) => void;
  closeDelete: () => void;
}

interface ArchiveHooks {
  replace: (room: Room) => void;
  setNotice: (text: string) => void;
  onUnauthorized: () => void;
}

/** Reports a refused archive: a 409 swaps in the room it carries so the next click is current. */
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

/** Rooms list, the create and delete dialog state and the archive toggle. */
export function useRoomsControl(
  props: RoomsProps,
  roomId: string | undefined,
  selectRoom: RoomsControl['selectRoom'],
) {
  const { api, onUnauthorized } = props;
  const list = useRooms(api, onUnauthorized);
  const [creating, setCreating] = useState(false);
  const [deleting, setDeleting] = useState<Room | undefined>(undefined);
  const { archiveNotice, onToggleArchive } = useArchiveToggle(api, list.replace, onUnauthorized);
  const control: RoomsControl = {
    list,
    roomId,
    selectRoom,
    onNewRoom: () => setCreating(true),
    onToggleArchive,
    archiveNotice,
    deleting,
    onAskDelete: setDeleting,
    closeDelete: () => setDeleting(undefined),
  };
  const room = list.rooms.find((candidate) => candidate.id === roomId);
  return { control, room, creating, close: () => setCreating(false) };
}

/** The rooms prop of the agent rail; picking a room or opening the dialog closes the phone drawer. */
export function railRooms(control: RoomsControl, drawer: RailDrawerState) {
  const { list, roomId, selectRoom, onNewRoom, onToggleArchive, onAskDelete } = control;
  const notice = control.archiveNotice;
  return {
    rooms: list.rooms,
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
    onDelete: onAskDelete,
    notice,
  };
}

interface CreateSlotProps extends RoomsProps {
  control: RoomsControl;
  creating: boolean;
  close: () => void;
}

/** The create-room dialog while open; a created room is listed and opened. */
export function CreateRoomSlot(props: CreateSlotProps) {
  const { control, creating, close, api, agents, defaultAgentId, onUnauthorized } = props;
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
      onUnauthorized={onUnauthorized}
      onClose={close}
      onCreated={onCreated}
    />
  );
}

/** The delete-room confirmation while a room awaits it; on success the room leaves the list. */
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

/** The create and delete dialogs of the rooms list. */
export function RoomDialogs(props: CreateSlotProps) {
  return (
    <>
      <CreateRoomSlot {...props} />
      <DeleteRoomSlot {...props} />
    </>
  );
}
