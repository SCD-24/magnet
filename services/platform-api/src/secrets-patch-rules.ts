import type { UpdateSecretRoutingRequest } from '@magnet/api-contract/secrets';
import type { UserSecretRow } from '@magnet/db';

export function turnsAskOff(row: UserSecretRow, patch: UpdateSecretRoutingRequest): boolean {
  return row.ask_each_time && patch.askEachTime === false;
}

export function turnsUnattendedOn(row: UserSecretRow, patch: UpdateSecretRoutingRequest): boolean {
  return !row.allow_unattended && patch.allowUnattended === true;
}

export function holdsBoth(row: UserSecretRow, patch: UpdateSecretRoutingRequest): boolean {
  const ask = patch.askEachTime ?? row.ask_each_time;
  return ask && (patch.allowUnattended ?? row.allow_unattended);
}
