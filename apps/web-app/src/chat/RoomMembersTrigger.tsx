import type { Ref } from 'react';
import { AgentAvatar } from './AgentAvatar';
import { ROOM_MEMBERS_ID, triggerLabel, type MemberView } from './roomMembersModel';

const STACK_SIZE = 3;

/** Props of MembersTrigger. */
export interface MembersTriggerProps {
  views: MemberView[];
  /** Members working right now. */
  working: number;
  open: boolean;
  triggerRef: Ref<HTMLButtonElement>;
  onToggle: () => void;
}

/**
 * The header's Members button: an avatar stack of the first members, the count and a pulsing
 * dot while any member is working.
 * @param props - the members, the working count and the open state.
 * @returns the trigger button.
 */
export function MembersTrigger(props: MembersTriggerProps) {
  const { views, working, open, triggerRef, onToggle } = props;
  return (
    <button
      type="button"
      ref={triggerRef}
      className="room-members-trigger"
      aria-label={triggerLabel(views.length, working)}
      aria-haspopup="dialog"
      aria-expanded={open}
      aria-controls={ROOM_MEMBERS_ID}
      onClick={onToggle}
    >
      <Stack views={views} working={working} />
      <span className="room-members-count" aria-hidden="true">
        {views.length}
      </span>
    </button>
  );
}

/**
 * The avatars side by side, with a working dot when any member is working.
 * @param props - the members and the working count.
 * @returns the stack.
 */
function Stack({ views, working }: { views: MemberView[]; working: number }) {
  return (
    <span className="room-members-stack" aria-hidden="true">
      {views.slice(0, STACK_SIZE).map((view) => (
        <AgentAvatar key={view.agent.id} agent={view.agent} />
      ))}
      {working > 0 && <span className="room-members-dot working-dot" />}
    </span>
  );
}

/**
 * Three placeholder circles shown in place of the trigger while the room loads.
 * @returns the skeleton.
 */
export function MembersSkeleton() {
  return (
    <span className="room-members-skeleton" aria-hidden="true" data-testid="members-skeleton">
      <span />
      <span />
      <span />
    </span>
  );
}
