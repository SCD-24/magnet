import type { ReactNode } from 'react';
import type { Room } from '@magnet/api-contract';
import { RAIL_DRAWER_ID } from './useRailDrawer';

/** Props of RoomHeader. */
export interface RoomHeaderProps {
  room: Room;
  /** The Members button with its popover, or a skeleton while the room loads. */
  control?: ReactNode;
  /** Opens the agent drawer; given only in the mobile layout. */
  onMenu?: (opener: HTMLElement) => void;
  menuOpen?: boolean;
}

function MenuIcon() {
  return (
    <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" focusable="false">
      <path d="M2 4h12M2 8h12M2 12h12" stroke="currentColor" strokeWidth="1.5" fill="none" />
    </svg>
  );
}

function MenuButton({ onMenu, open }: { onMenu: (opener: HTMLElement) => void; open: boolean }) {
  return (
    <button
      type="button"
      className="chat-header-menu"
      data-rail-drawer-trigger=""
      aria-label="Open agent list"
      aria-haspopup="dialog"
      aria-expanded={open}
      aria-controls={RAIL_DRAWER_ID}
      onClick={(e) => onMenu(e.currentTarget)}
    >
      <MenuIcon />
    </button>
  );
}

/**
 * The room header: title, the Archived badge and the members control. In the mobile layout a
 * menu button that opens the drawer leads it.
 * @param props - the room, the members control and the optional drawer controls.
 * @returns the header.
 */
export function RoomHeader({ room, control, onMenu, menuOpen = false }: RoomHeaderProps) {
  return (
    <header className="chat-header room-header">
      {onMenu && <MenuButton onMenu={onMenu} open={menuOpen} />}
      <h2 className="chat-header-name">{room.title}</h2>
      {room.archived_at && <span className="room-badge">Archived</span>}
      {control}
    </header>
  );
}
