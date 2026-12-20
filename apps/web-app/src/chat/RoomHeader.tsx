import type { ReactNode } from 'react';
import type { Room } from '@magnet/api-contract';
import type { Agent } from '../api';
import { AgentAvatar } from './AgentAvatar';
import { formatHandle } from './handle';
import { RAIL_DRAWER_ID } from './useRailDrawer';

const MIN_AGENTS_FOR_LEAD = 2;

export interface HeaderLead {
  agent: Agent;
  others: number;
}

export interface RoomHeaderProps {
  room: Room;
  control?: ReactNode;
  onMenu?: (opener: HTMLElement) => void;
  menuOpen?: boolean;
  lead?: HeaderLead;
}

export function headerLead(room: Room, members: readonly Agent[]): HeaderLead | undefined {
  if (members.length < MIN_AGENTS_FOR_LEAD) return undefined;
  const agent = members.find((member) => member.id === room.lead_agent_id);
  if (!agent || agent.status === 'archived') return undefined;
  return { agent, others: members.length - 1 };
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

function plural(count: number, word: string): string {
  return `${String(count)} ${word}${count === 1 ? '' : 's'}`;
}

function LeadLine({ lead }: { lead: HeaderLead }) {
  const name = formatHandle(lead.agent.handle);
  return (
    <span className="room-header-lead">
      <AgentAvatar agent={lead.agent} />
      <span className="visually-hidden">{name}, lead</span>
      <span className="room-header-lead-name" aria-hidden="true">
        {name}
      </span>
      <span className="room-badge" aria-hidden="true">
        Lead
      </span>
      <span className="room-header-others">
        <span aria-hidden="true">+{plural(lead.others, 'agent')}</span>
        <span className="visually-hidden">{plural(lead.others, 'other agent')}</span>
      </span>
    </span>
  );
}

export function RoomHeader({ room, control, onMenu, menuOpen = false, lead }: RoomHeaderProps) {
  return (
    <header className="chat-header room-header">
      {onMenu && <MenuButton onMenu={onMenu} open={menuOpen} />}
      <h2 className="chat-header-name">{room.title}</h2>
      {room.archived_at && <span className="room-badge">Archived</span>}
      {lead && <LeadLine lead={lead} />}
      {control}
    </header>
  );
}
