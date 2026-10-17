import { useState } from 'react';
import type { Room } from '@magnet/api-contract';
import type { Agent, Api } from '../api';
import { CreateRoomDialog } from './CreateRoomDialog';
import type { RailDrawer as RailDrawerState } from './useRailDrawer';
import { useRooms, type RoomList } from './useRooms';

/** The slice of ChatViewProps the rooms controls use. */
export interface RoomsProps {
  agents: Agent[];
  api: Api;
  onUnauthorized: () => void;
}

export interface RoomsControl {
  list: RoomList;
  roomId?: string;
  selectRoom: (id: string | undefined) => void;
  onNewRoom: () => void;
  onToggleArchive: (room: Room) => void;
}

/** Rooms list, the create dialog flag and the archive toggle. */
export function useRoomsControl(
  props: RoomsProps,
  roomId: string | undefined,
  selectRoom: RoomsControl['selectRoom'],
) {
  const { api, onUnauthorized } = props;
  const list = useRooms(api, onUnauthorized);
  const [creating, setCreating] = useState(false);
  const { replace } = list;
  const onToggleArchive = (room: Room): void => {
    const archived = room.archived_at !== null;
    Promise.resolve()
      .then(() => api.updateRoom(room.id, room.version, { archived: !archived }))
      .then(replace, () => undefined);
  };
  const control: RoomsControl = {
    list,
    roomId,
    selectRoom,
    onNewRoom: () => setCreating(true),
    onToggleArchive,
  };
  const room = list.rooms.find((candidate) => candidate.id === roomId);
  return { control, room, creating, close: () => setCreating(false) };
}

/** The rooms prop of the agent rail; picking a room or opening the dialog closes the phone drawer. */
export function railRooms(control: RoomsControl, drawer: RailDrawerState) {
  const { list, roomId, selectRoom, onNewRoom, onToggleArchive } = control;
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
  };
}

interface CreateSlotProps extends RoomsProps {
  control: RoomsControl;
  creating: boolean;
  close: () => void;
}

/** The create-room dialog while open; a created room is listed and opened. */
export function CreateRoomSlot(props: CreateSlotProps) {
  const { control, creating, close, api, agents, onUnauthorized } = props;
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
      onUnauthorized={onUnauthorized}
      onClose={close}
      onCreated={onCreated}
    />
  );
}
