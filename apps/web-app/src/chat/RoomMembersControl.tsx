import { useEffect, useRef, useState } from 'react';
import type { Room } from '@magnet/api-contract';
import type { Agent } from '../api';
import type { RoomDetail } from '../roomsApi';
import { memberViews } from './roomMembersModel';
import { MembersTrigger } from './RoomMembersTrigger';
import { RoomMembersPopover } from './RoomMembersPopover';
import type { RoomMembership } from './useRoomMembership';

/** Props of RoomMembersControl. */
export interface RoomMembersControlProps {
  room: Room;
  detail: RoomDetail;
  agents: Agent[];
  /** Agents that own a pending task in this room right now. */
  workingIds: readonly string[];
  /** Agents whose 1:1 chat has unread replies. */
  unreadIds: ReadonlySet<string>;
  membership: RoomMembership;
  mobile: boolean;
  /** Opens an agent's 1:1 chat. */
  onOpenAgent: (agentId: string) => void;
  /** Opens the New agent modal. */
  onNewAgent?: () => void;
}

/** Open state of the popover: closes on Escape and on a press outside it (desktop). */
function useOpen(mobile: boolean) {
  const [open, setOpen] = useState(false);
  const wrap = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const close = (restoreFocus: boolean): void => {
    setOpen(false);
    if (restoreFocus) trigger.current?.focus();
  };
  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape' && !event.defaultPrevented) close(true);
    };
    const onDown = (event: PointerEvent): void => {
      if (!mobile && !wrap.current?.contains(event.target as Node)) close(false);
    };
    document.addEventListener('keydown', onKey);
    document.addEventListener('pointerdown', onDown);
    return () => {
      document.removeEventListener('keydown', onKey);
      document.removeEventListener('pointerdown', onDown);
    };
  }, [open, mobile]);
  return { open, setOpen, wrap, trigger, close };
}

/** The member rows, the agents that could still be added and how many members are working. */
function useMemberData(props: RoomMembersControlProps) {
  const { detail, agents, workingIds, unreadIds } = props;
  const views = memberViews({ detail, agents, workingIds, unreadIds });
  const memberIds = detail.members.map((member) => member.agent_id);
  const candidates = agents.filter(
    (agent) => !memberIds.includes(agent.id) && agent.status !== 'archived',
  );
  return { views, candidates, working: views.filter((view) => view.working).length };
}

function Announce({ text }: { text: string }) {
  return (
    <p className="visually-hidden" aria-live="polite">
      {text}
    </p>
  );
}

/** The popover's props; choosing an agent or New agent closes it without taking focus back. */
function popoverProps(props: RoomMembersControlProps, close: (restoreFocus: boolean) => void) {
  const { room, membership, mobile, onOpenAgent, onNewAgent } = props;
  const leave = (action: () => void): void => {
    close(false);
    action();
  };
  return {
    membership,
    mobile,
    archived: room.archived_at !== null,
    onClose: () => close(true),
    onNewAgent: onNewAgent && (() => leave(onNewAgent)),
    onOpenAgent: (id: string) => leave(() => onOpenAgent(id)),
  };
}

/**
 * The Members button of the room header with its popover (a bottom sheet on phones) and the
 * live region that announces the results of membership changes.
 * @param props - the room, its members and the callbacks.
 * @returns the control.
 */
export function RoomMembersControl(props: RoomMembersControlProps) {
  const { open, setOpen, wrap, trigger, close } = useOpen(props.mobile);
  const { views, candidates, working } = useMemberData(props);
  const toggle = (): void => (open ? close(true) : setOpen(true));
  return (
    <div className="room-members-wrap" ref={wrap}>
      <MembersTrigger
        views={views}
        working={working}
        open={open}
        triggerRef={trigger}
        onToggle={toggle}
      />
      {open && (
        <RoomMembersPopover {...popoverProps(props, close)} views={views} candidates={candidates} />
      )}
      <Announce text={props.membership.announcement} />
    </div>
  );
}
