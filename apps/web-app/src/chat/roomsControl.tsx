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
  /** Room whose rename dialog is open, if any. */
  renaming?: Room;
  onAskRename: (room: Room) => void;
  closeRename: () => void;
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

function useRenaming() {
  const [renaming, setRenaming] = useState<Room | undefined>(undefined);
  return { renaming, onAskRename: setRenaming, closeRename: () => setRenaming(undefined) };
}

/**
 * Whether the New room dialog is open, and the form a New agent detour left behind (a plain
 * New room starts from the first-room preset instead).
 */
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

/** Rooms list, the create and delete dialog state and the archive toggle. */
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

/** The first-room hint as a conversation card needs it: the button's label and how to open the dialog. */
export function roomHintOf(control: RoomsControl, agents: Agent[]): RoomHint | undefined {
  const { list, onNewRoom } = control;
  const preset = list.loaded ? firstRoomPreset(agents, list.rooms) : undefined;
  return preset && { label: firstRoomLabel(preset, agents), onNewRoom };
}

/** The rooms prop of the agent rail; picking a room or opening the dialog closes the phone drawer. */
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

/** The phone header of the placeholder: only the button that opens the agent drawer. */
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

/**
 * The main slot while the remembered room is checked: no conversation or composer, so nothing can
 * be typed to the wrong recipient. Phones keep the way to the rail.
 * @param props - the phone breakpoint and drawer.
 * @returns the loading placeholder.
 */
export function RestoringRoom({ mobile, drawer }: { mobile: boolean; drawer: RailDrawerState }) {
  return (
    <div className="chat-main">
      {mobile && <RestoringHeader drawer={drawer} />}
      <ThreadSkeleton />
    </div>
  );
}

interface CreateSlotProps extends RoomsProps {
  /** Opens the new-agent dialog; the create dialog's one-agent hint offers it. */
  onNewAgent?: () => void;
  /** Opens it and hands the created agent back, so the dialog can reopen with that agent ticked. */
  onNewAgentThen?: (onCreated: (agent: Agent) => void) => void;
  control: RoomsControl;
  creating: boolean;
  /** The form to reopen with after New agent; absent for a plain New room. */
  draft?: RoomPreset;
  reopen?: (draft: RoomPreset) => void;
  close: () => void;
}

/**
 * What the dialog's New agent does: with a way back, the created agent joins the form. The hint
 * that offers it shows for a user with one agent, who has ticked nothing yet, so that agent is
 * ticked too: the point of the detour is a room of two.
 */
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

/** The create-room dialog while open; a created room is listed and opened. */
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

/** Puts focus back on a room's rail row once the dialog that came from it has unmounted. */
function focusRoomRow(roomId: string): void {
  window.setTimeout(() => {
    document.querySelector<HTMLElement>(`[data-room-id="${CSS.escape(roomId)}"]`)?.focus();
  }, 0);
}

/** The rename-room dialog while a room is being renamed; the new title shows in the rail at once. */
export function RenameRoomSlot(props: RoomsProps & { control: RoomsControl }) {
  const { control, api, onUnauthorized } = props;
  const target = control.renaming;
  // The listed room, so a 409's fresh version reaches the dialog.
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

/** The create, rename and delete dialogs of the rooms list. */
export function RoomDialogs(props: CreateSlotProps) {
  return (
    <>
      <CreateRoomSlot {...props} />
      <RenameRoomSlot {...props} />
      <DeleteRoomSlot {...props} />
    </>
  );
}
