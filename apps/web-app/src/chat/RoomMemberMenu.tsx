import { MenuItem, MenuShell, type MenuCloseReason } from './AgentContextMenu';
import { LEAD_CANNOT_LEAVE_NOTICE } from './useRoomMembership';
import type { MemberView } from './roomMembersModel';

/** Props of RoomMemberMenu. */
export interface RoomMemberMenuProps {
  view: MemberView;
  x: number;
  y: number;
  onSetLead: (agentId: string | null) => void;
  onToggleWake: () => void;
  onRemove: () => void;
  onClose: (reason: MenuCloseReason) => void;
}

type Choose = (action: () => void) => () => void;

function LeadItem({
  view,
  choose,
  onSetLead,
}: Pick<RoomMemberMenuProps, 'view' | 'onSetLead'> & { choose: Choose }) {
  const next = view.lead ? null : view.agent.id;
  return (
    <MenuItem
      label={view.lead ? 'Clear lead' : 'Make lead'}
      onChoose={choose(() => onSetLead(next))}
    />
  );
}

/**
 * The row menu of a member: lead, wake mode and removal. The lead cannot be removed.
 * @param props - the member, the menu position and the actions.
 * @returns the menu popover.
 */
export function RoomMemberMenu(props: RoomMemberMenuProps) {
  const { view, x, y, onSetLead, onToggleWake, onRemove, onClose } = props;
  const choose: Choose = (action) => () => {
    action();
    onClose('action');
  };
  const all = view.member.wake === 'all';
  return (
    <MenuShell x={x} y={y} label="Member actions" onClose={onClose}>
      <LeadItem view={view} choose={choose} onSetLead={onSetLead} />
      <MenuItem
        label={all ? 'Wake only when mentioned' : 'Wake on every message'}
        onChoose={choose(onToggleWake)}
      />
      <hr className="room-menu-separator" />
      <MenuItem label="Remove from room" danger disabled={view.lead} onChoose={choose(onRemove)} />
      {view.lead && <p className="room-menu-reason">{LEAD_CANNOT_LEAVE_NOTICE}</p>}
    </MenuShell>
  );
}
