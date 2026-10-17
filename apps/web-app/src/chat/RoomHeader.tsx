import type { Room } from '@magnet/api-contract';
import type { Agent } from '../api';
import { AgentAvatar } from './AgentAvatar';
import { formatHandle } from './handle';
import { RAIL_DRAWER_ID } from './useRailDrawer';

/** Props of RoomHeader. */
export interface RoomHeaderProps {
  room: Room;
  /** The room's member agents, in member order. */
  members: Agent[];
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

function MemberList({ members }: { members: Agent[] }) {
  return (
    <ul className="room-members" aria-label="Members">
      {members.map((member) => (
        <li key={member.id} className="room-member">
          <AgentAvatar agent={member} />
          <span className="visually-hidden">{formatHandle(member.handle)}</span>
        </li>
      ))}
    </ul>
  );
}

/**
 * The room header: title, member avatars, the lead and an Archived badge. In the mobile layout a
 * menu button that opens the drawer leads it.
 * @param props - the room, its members and the optional drawer controls.
 * @returns the header.
 */
export function RoomHeader({ room, members, onMenu, menuOpen = false }: RoomHeaderProps) {
  const lead = members.find((member) => member.id === room.lead_agent_id);
  return (
    <header className="chat-header room-header">
      {onMenu && <MenuButton onMenu={onMenu} open={menuOpen} />}
      <h2 className="chat-header-name">{room.title}</h2>
      {room.archived_at && <span className="room-badge">Archived</span>}
      <MemberList members={members} />
      {lead && (
        <p className="room-lead">
          <span className="room-lead-label">Lead</span> {formatHandle(lead.handle)}
        </p>
      )}
    </header>
  );
}
