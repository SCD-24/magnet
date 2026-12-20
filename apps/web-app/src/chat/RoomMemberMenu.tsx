import { MenuItem, MenuShell, type MenuCloseReason } from './AgentContextMenu';
import { leadMenuLabel, type MemberView } from './roomMembersModel';

export interface RoomMemberMenuProps {
  view: MemberView;
  memberCount: number;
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
  memberCount,
  choose,
  onSetLead,
}: Pick<RoomMemberMenuProps, 'view' | 'memberCount' | 'onSetLead'> & { choose: Choose }) {
  const label = leadMenuLabel(view, memberCount);
  if (!label) return null;
  const next = view.lead ? null : view.agent.id;
  return <MenuItem label={label} onChoose={choose(() => onSetLead(next))} />;
}

export function RoomMemberMenu(props: RoomMemberMenuProps) {
  const { view, memberCount, x, y, onSetLead, onToggleWake, onRemove, onClose } = props;
  const choose: Choose = (action) => () => {
    action();
    onClose('action');
  };
  const all = view.member.wake === 'all';
  return (
    <MenuShell x={x} y={y} label="Member actions" onClose={onClose}>
      <LeadItem view={view} memberCount={memberCount} choose={choose} onSetLead={onSetLead} />
      <MenuItem
        label={all ? 'Wake only when mentioned' : 'Wake on every message'}
        onChoose={choose(onToggleWake)}
      />
      <hr className="room-menu-separator" />
      <MenuItem label="Remove from room" danger onChoose={choose(onRemove)} />
    </MenuShell>
  );
}
