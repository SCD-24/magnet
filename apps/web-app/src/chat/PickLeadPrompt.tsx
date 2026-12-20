import { useId, useState } from 'react';
import type { Agent } from '../api';
import { formatHandle } from './handle';
import { SAVE_FAILED_TEXT } from './useRoomMembership';

export interface PickLeadPromptProps {
  members: Agent[];
  onPick: (agentId: string) => Promise<boolean>;
}

function usePick(onPick: PickLeadPromptProps['onPick']) {
  const [failed, setFailed] = useState(false);
  const pick = (agentId: string) => async () => {
    setFailed(false);
    setFailed(!(await onPick(agentId)));
  };
  return { failed, pick };
}

function LeadButtons({ members, pick }: { members: Agent[]; pick: PickAction['pick'] }) {
  return (
    <div className="pick-lead-actions">
      {members.map((agent) => (
        <button key={agent.id} type="button" className="button" onClick={pick(agent.id)}>
          Make {formatHandle(agent.handle)} lead
        </button>
      ))}
    </div>
  );
}

type PickAction = ReturnType<typeof usePick>;

export function PickLeadPrompt({ members, onPick }: PickLeadPromptProps) {
  const headingId = useId();
  const { failed, pick } = usePick(onPick);
  return (
    <section className="pick-lead" aria-labelledby={headingId}>
      <h2 id={headingId} className="pick-lead-title">
        Pick a lead
      </h2>
      <p className="pick-lead-text">
        This room has more than one agent. The lead answers messages that name no one.
      </p>
      <LeadButtons members={members} pick={pick} />
      {failed && (
        <p className="room-members-notice" role="alert">
          {SAVE_FAILED_TEXT}
        </p>
      )}
    </section>
  );
}
