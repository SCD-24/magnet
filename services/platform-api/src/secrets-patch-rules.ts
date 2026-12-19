import type { UpdateSecretRoutingRequest } from '@magnet/api-contract/secrets';
import type { UserSecretRow } from '@magnet/db';

/** Whether a patch turns `ask_each_time` off on a row where it is on: it weakens the gate. */
export function turnsAskOff(row: UserSecretRow, patch: UpdateSecretRoutingRequest): boolean {
  return row.ask_each_time && patch.askEachTime === false;
}

/**
 * Whether a patch turns `allow_unattended` on where it is off: it lets a routine's run use the
 * secret with nobody to approve each use (#198), so it needs a fresh step-up, as turning "ask me
 * each time" off does. Turning it off weakens nothing and needs none.
 */
export function turnsUnattendedOn(row: UserSecretRow, patch: UpdateSecretRoutingRequest): boolean {
  return !row.allow_unattended && patch.allowUnattended === true;
}

/** Whether the row would hold both flags once the patch is applied (the table refuses it too). */
export function holdsBoth(row: UserSecretRow, patch: UpdateSecretRoutingRequest): boolean {
  const ask = patch.askEachTime ?? row.ask_each_time;
  return ask && (patch.allowUnattended ?? row.allow_unattended);
}
