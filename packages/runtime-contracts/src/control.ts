import { z } from 'zod';

/** Type of the event computer-runtime appends with every computer control lock change. */
export const COMPUTER_CONTROL_CHANGED_EVENT = 'computer.control_changed';
/** Temporal signal agent-runtime sends to a task workflow when the user hands the computer back. */
export const CONTROL_RELEASED_SIGNAL = 'controlReleased';
/** Max time a workflow waits for the user to hand the computer back before retrying the action. */
export const CONTROL_WAIT_MS = 900_000;
/** Guard BLOCK reason for a computer action proposed while the user holds the control lock. */
export const CONTROL_HELD_REASON = 'control_held_by_user';

/** Zod schema of the computer.control_changed payload fields agent-runtime reads. */
export const controlChangedSchema = z.object({
  agent_id: z.string().min(1),
  from: z.string(),
  to: z.string(),
});

/** Payload of the controlReleased signal. */
export interface ControlReleasedSignal {
  agentId: string;
}
