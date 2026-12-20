import { useRef, type RefObject } from 'react';
import { FIRST_ROOM_HINT, useNudgeDismissal } from '../onboarding/nudges';
import type { Room } from '@magnet/api-contract';
import { MenuItem, MenuShell, type MenuCloseReason } from './AgentContextMenu';
import { useRowContextMenu, type RowMenuProps } from './useRowContextMenu';

export const ROOMS_LABEL = 'ROOMS';

export interface RoomRailGroupProps {
  rooms: Room[];
  selectedRoomId?: string;
  onSelect: (id: string) => void;
  onNewRoom?: () => void;
  onToggleArchive?: (room: Room) => void;
  onRename?: (room: Room) => void;
  onDelete?: (room: Room) => void;
  notice?: string;
  firstRoomLabel?: string;
  nudgeScope?: string;
}

export const DISMISS_ROOM_HINT_LABEL = 'Dismiss room suggestion';

const DEFAULT_NUDGE_SCOPE = 'default';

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

function nudgeProps({ firstRoomLabel, nudgeScope = DEFAULT_NUDGE_SCOPE }: RoomRailGroupProps) {
  return { hint: firstRoomLabel, scope: nudgeScope };
}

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
  menuProps?: RowMenuProps;
}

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
