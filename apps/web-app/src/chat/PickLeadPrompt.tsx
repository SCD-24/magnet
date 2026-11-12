import { useId, useState } from 'react';
import type { Agent } from '../api';
import { formatHandle } from './handle';
import { SAVE_FAILED_TEXT } from './useRoomMembership';

/** Props of PickLeadPrompt. */
export interface PickLeadPromptProps {
  /** The room's member agents; one button each. */
  members: Agent[];
  /** Makes the agent the lead; resolves false when the change could not be saved. */
  onPick: (agentId: string) => Promise<boolean>;
}

/**
 * The pick action and whether the last pick failed to save.
 * @param onPick - makes an agent the lead.
 * @returns the failure flag and a click handler factory per agent.
 */
function usePick(onPick: PickLeadPromptProps['onPick']) {
  const [failed, setFailed] = useState(false);
  const pick = (agentId: string) => async () => {
    setFailed(false);
    setFailed(!(await onPick(agentId)));
  };
  return { failed, pick };
}

/** One "Make @handle lead" button per member. */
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

/**
 * Asks for a lead in a room of 2+ agents that has none (a room made before leads were required).
 * The host hides it once the room has a lead.
 * @param props - the members and the pick action.
 * @returns the prompt region.
 */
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
