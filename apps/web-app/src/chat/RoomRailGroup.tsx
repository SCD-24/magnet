import { useRef, type RefObject } from 'react';
import { useNudgeDismissal } from '../onboarding/nudges';
import type { Room } from '@magnet/api-contract';
import { MenuItem, MenuShell, type MenuCloseReason } from './AgentContextMenu';
import { useRowContextMenu, type RowMenuProps } from './useRowContextMenu';

/** Section label above the room rows. */
export const ROOMS_LABEL = 'ROOMS';

/** Props of RoomRailGroup. */
export interface RoomRailGroupProps {
  rooms: Room[];
  /** Id of the open room; its row is marked current. */
  selectedRoomId?: string;
  onSelect: (id: string) => void;
  /** Shows the '+ New room' button. */
  onNewRoom?: () => void;
  /** Archives or unarchives a room; adds a context menu to the rows. */
  onToggleArchive?: (room: Room) => void;
  /** Asks to rename a room; adds a Rename room… item to the row menu. */
  onRename?: (room: Room) => void;
  /** Asks to permanently delete an archived room; adds a Delete item to the row menu. */
  onDelete?: (room: Room) => void;
  /** Failure of the last archive or unarchive; shown and announced as an alert. */
  notice?: string;
  /** Label of the first-room hint's button; the hint shows only with this and `onNewRoom`. */
  firstRoomLabel?: string;
  /** Whose dismissal of the first-room hint is remembered (the username). */
  nudgeScope?: string;
}

/** Accessible name of the hint's dismiss button. */
export const DISMISS_ROOM_HINT_LABEL = 'Dismiss room suggestion';

/** Scope of the dismissal when the caller names none, as `ChatView` defaults its storage scope. */
const DEFAULT_NUDGE_SCOPE = 'default';

/** Said under New room to a user with several agents and no room. */
const FIRST_ROOM_HINT = 'Put your agents in one room so they can work together.';

/** Closes the menu; after Escape the row it came from gets focus back. */
function closeMenu(close: () => void, group: RefObject<HTMLDivElement | null>, roomId: string) {
  return (reason: MenuCloseReason): void => {
    close();
    if (reason !== 'escape') return;
    const row = group.current?.querySelector<HTMLElement>(`[data-room-id="${CSS.escape(roomId)}"]`);
    window.setTimeout(() => row?.focus(), 0);
  };
}

function RoomGlyph() {
  return (
    <span className="room-glyph" aria-hidden="true">
      #
    </span>
  );
}

interface MenuProps {
  room: Room;
  x: number;
  y: number;
  onToggleArchive: (room: Room) => void;
  onRename?: (room: Room) => void;
  onDelete?: (room: Room) => void;
  onClose: (reason: MenuCloseReason) => void;
}

/**
 * Context menu of a room row: rename, archive or unarchive, and a danger Delete that is enabled only
 * while the room is archived.
 * @param props - the room, position and callbacks.
 * @returns the menu popover.
 */
export function RoomContextMenu(props: MenuProps) {
  const { room, x, y, onToggleArchive, onRename, onDelete, onClose } = props;
  const archived = room.archived_at !== null;
  const choose = (act: (room: Room) => void) => (): void => {
    act(room);
    onClose('action');
  };
  return (
    <MenuShell x={x} y={y} label="Room actions" onClose={onClose}>
      {onRename && <MenuItem label="Rename room…" onChoose={choose(onRename)} />}
      <MenuItem
        label={archived ? 'Unarchive room' : 'Archive room'}
        onChoose={choose(onToggleArchive)}
      />
      {onDelete && (
        <MenuItem label="Delete room…" danger disabled={!archived} onChoose={choose(onDelete)} />
      )}
    </MenuShell>
  );
}

function NewRoomButton({
  onClick,
  buttonRef,
}: {
  onClick: () => void;
  buttonRef: RefObject<HTMLButtonElement | null>;
}) {
  return (
    <button
      ref={buttonRef}
      type="button"
      className="rail-new-agent rail-new-room"
      onClick={onClick}
    >
      <span className="rail-new-agent-plus" aria-hidden="true">
        +
      </span>
      <span className="rail-new-agent-text">New room</span>
    </button>
  );
}

interface HintProps {
  label: string;
  onClick: () => void;
  onDismiss: () => void;
}

/** Offers the prefilled New room; opening the dialog creates nothing. Gone once a room exists, or once dismissed. */
function FirstRoomHint({ label, onClick, onDismiss }: HintProps) {
  return (
    <div className="rail-rooms-hint">
      <p className="rail-rooms-hint-text">{FIRST_ROOM_HINT}</p>
      <button type="button" className="button button-sm rail-rooms-hint-button" onClick={onClick}>
        {label}
      </button>
      <button
        type="button"
        className="rail-rooms-hint-dismiss"
        aria-label={DISMISS_ROOM_HINT_LABEL}
        onClick={onDismiss}
      >
        <span aria-hidden="true">×</span>
      </button>
    </div>
  );
}

interface ControlsProps {
  onNewRoom: () => void;
  hint?: string;
  scope: string;
}

/** The hint's label and whose dismissal is remembered. */
function nudgeProps({ firstRoomLabel, nudgeScope = DEFAULT_NUDGE_SCOPE }: RoomRailGroupProps) {
  return { hint: firstRoomLabel, scope: nudgeScope };
}

/**
 * The New room button and, for a user with several agents and no room, the hint under it. The hint
 * can be dismissed for good; the button keeps opening the prefilled dialog, and takes the focus the
 * dismiss button held.
 */
function NewRoomControls({ onNewRoom, hint, scope }: ControlsProps) {
  const { dismissed, dismiss } = useNudgeDismissal('room', scope);
  const button = useRef<HTMLButtonElement>(null);
  const onDismiss = (): void => {
    dismiss();
    button.current?.focus();
  };
  return (
    <>
      <NewRoomButton onClick={onNewRoom} buttonRef={button} />
      {hint && !dismissed && (
        <FirstRoomHint label={hint} onClick={onNewRoom} onDismiss={onDismiss} />
      )}
    </>
  );
}

interface RowProps {
  room: Room;
  selected: boolean;
  onSelect: (id: string) => void;
  /** Context-menu handlers; absent without an archive action. */
  menuProps?: RowMenuProps;
}

/** The failure of the last archive or unarchive; an alert, so a screen reader announces it. */
function RoomNotice({ text }: { text?: string }) {
  if (!text) return null;
  return (
    <p role="alert" className="field-error">
      {text}
    </p>
  );
}

function RoomRow({ room, selected, onSelect, menuProps }: RowProps) {
  return (
    <li>
      <button
        type="button"
        className="rail-item room-item"
        data-room-id={room.id}
        data-archived={room.archived_at ? '' : undefined}
        aria-current={selected ? 'true' : undefined}
        aria-haspopup={menuProps ? 'menu' : undefined}
        onClick={() => onSelect(room.id)}
        {...menuProps}
      >
        <RoomGlyph />
        <span className="rail-item-text">
          <span className="rail-item-name">{room.title}</span>
          {room.archived_at && <span className="room-rail-archived">Archived</span>}
        </span>
      </button>
    </li>
  );
}

function RoomList(props: RoomRailGroupProps & { rowProps?: (id: string) => RowMenuProps }) {
  const { rooms, selectedRoomId, onSelect, rowProps } = props;
  // An empty list would be announced as a list of nothing.
  if (rooms.length === 0) return null;
  return (
    <ul className="room-list" aria-label="Rooms">
      {rooms.map((room) => (
        <RoomRow
          key={room.id}
          room={room}
          selected={room.id === selectedRoomId}
          onSelect={onSelect}
          menuProps={rowProps?.(room.id)}
        />
      ))}
    </ul>
  );
}

/**
 * The Rooms group of the rail: a label, the New room button and one row per room. Rows open the
 * room; archived rooms say so. With `onToggleArchive`, rows have a context menu (right-click,
 * Shift+F10, ContextMenu key, long-press).
 * @param props - rooms, selection and callbacks.
 * @returns the group.
 */
export function RoomRailGroup(props: RoomRailGroupProps) {
  const { rooms, onNewRoom, onToggleArchive, onRename, onDelete, notice } = props;
  const group = useRef<HTMLDivElement>(null);
  const { target, rowProps, close } = useRowContextMenu();
  const menuRoom = target && rooms.find((room) => room.id === target.agentId);
  return (
    <div ref={group} className="rail-rooms">
      <p className="rail-label">{ROOMS_LABEL}</p>
      {onNewRoom && <NewRoomControls onNewRoom={onNewRoom} {...nudgeProps(props)} />}
      <RoomNotice text={notice} />
      <RoomList {...props} rowProps={onToggleArchive ? rowProps : undefined} />
      {onToggleArchive && target && menuRoom && (
        <RoomContextMenu
          room={menuRoom}
          x={target.x}
          y={target.y}
          onToggleArchive={onToggleArchive}
          onRename={onRename}
          onDelete={onDelete}
          onClose={closeMenu(close, group, menuRoom.id)}
        />
      )}
    </div>
  );
}
