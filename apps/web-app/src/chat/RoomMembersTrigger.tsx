import type { Ref } from 'react';
import { AgentAvatar } from './AgentAvatar';
import { ROOM_MEMBERS_ID, triggerLabel, type MemberView } from './roomMembersModel';

const STACK_SIZE = 3;

export interface MembersTriggerProps {
  views: MemberView[];
  working: number;
  open: boolean;
  triggerRef: Ref<HTMLButtonElement>;
  onToggle: () => void;
}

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

export function MembersSkeleton() {
  return (
    <span className="room-members-skeleton" aria-hidden="true" data-testid="members-skeleton">
      <span />
      <span />
      <span />
    </span>
  );
}
