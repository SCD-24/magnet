import { z } from 'zod';
import { NOT_RUN_CLASS_PREFIX } from './tool-outcome.js';

export const COMPUTER_CONTROL_CHANGED_EVENT = 'computer.control_changed';
export const CONTROL_RELEASED_SIGNAL = 'controlReleased';
export const CONTROL_WAIT_MS = 900_000;
export const CONTROL_WAIT_TOTAL_MS = 7_200_000;
export const CONTROL_HELD_REASON = 'control_held_by_user';
export const CONTROL_HELD_CLASS = `${NOT_RUN_CLASS_PREFIX}control_held`;

export type ControlWaitResult = 'released' | 'held';

export const CONTROL_RETURNED_TEXT =
  'Not run: the user took control of the desktop before this action ran. Control is back with you. The user may have changed the screen, so take a screenshot and re-check before you continue. Do not assume your last action happened.';

export const CONTROL_STILL_HELD_TEXT =
  'Not run: the user still has control of the desktop. Do not retry computer actions now. Finish what you can without the computer and say that the rest waits for the user to hand back control.';

export function isControlHeldOutcome(payload: { errorClass?: unknown }): boolean {
  return payload.errorClass === CONTROL_HELD_CLASS;
}

export const controlChangedSchema = z.object({
  agent_id: z.string().min(1),
  from: z.string(),
  to: z.string(),
});

export interface ControlReleasedSignal {
  agentId: string;
}
