import { z } from 'zod';
import { NOT_RUN_CLASS_PREFIX } from './tool-outcome.js';

/** Type of the event computer-runtime appends with every computer control lock change. */
export const COMPUTER_CONTROL_CHANGED_EVENT = 'computer.control_changed';
/** Temporal signal agent-runtime sends to a task workflow when the user hands the computer back. */
export const CONTROL_RELEASED_SIGNAL = 'controlReleased';
/** One slice of the wait: max time a workflow waits for the user to hand the computer back per wait. */
export const CONTROL_WAIT_MS = 900_000;
/** Max total time (2 hours) a workflow waits for the user to hand the computer back. */
export const CONTROL_WAIT_TOTAL_MS = 7_200_000;
/** Guard BLOCK reason for a computer action proposed while the user holds the control lock. */
export const CONTROL_HELD_REASON = 'control_held_by_user';
/** tool.outcome errorClass of a computer action not run because the user held the control lock. */
export const CONTROL_HELD_CLASS = `${NOT_RUN_CLASS_PREFIX}control_held`;

/** How a workflow's control wait ended: the user handed control back, or still held it. */
export type ControlWaitResult = 'released' | 'held';

/** Tool result text for an action not run, once the user has handed control back. */
export const CONTROL_RETURNED_TEXT =
  'Not run: the user took control of the desktop before this action ran. Control is back with you. The user may have changed the screen, so take a screenshot and re-check before you continue. Do not assume your last action happened.';

/** Tool result text for an action not run while the user still holds control after the wait. */
export const CONTROL_STILL_HELD_TEXT =
  'Not run: the user still has control of the desktop. Do not retry computer actions now. Finish what you can without the computer and say that the rest waits for the user to hand back control.';

/**
 * Whether a (possibly unparsed) tool.outcome payload marks a call not run under user control.
 * @param payload - the payload; only errorClass is read, whatever the status.
 * @returns true iff errorClass is CONTROL_HELD_CLASS.
 */
export function isControlHeldOutcome(payload: { errorClass?: unknown }): boolean {
  return payload.errorClass === CONTROL_HELD_CLASS;
}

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
