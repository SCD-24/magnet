/**
 * Storing a secret's value, with a best-effort cleanup after a PutSecret whose outcome is unknown
 * (a timeout, Unavailable or an upstream error). The call may still have written the credential to Vault while the transaction rolls back, which
 * would leave a live credential with no row (a created secret) or a live value on a pending row;
 * the cleanup deletes it again.
 */
import type { UserSecretRow } from '@magnet/db';
import type { SetSecretValueRequest } from '@magnet/api-contract/secrets';
import type { Client } from '@connectrpc/connect';
import type { UserSecrets } from '@magnet/guard-proto';
import type { Logger } from '@magnet/service-kit';
import type pg from 'pg';
import { GatewayFailure, deleteSecret, misfit, putSecret } from './secrets-gateway.js';
import type { Refusal } from './secrets-gateway.js';
import { hostWrite, lockLiveSecret, markValueStored } from './secrets-store.js';

/** Longest the cleanup delete may take. It runs inside the transaction, right after the write's own deadline. */
export const CLEANUP_TIMEOUT_MS = 3_000;

/** Take the credential back out of Vault, with the host's routes as they are without it. */
async function cleanUp(
  grpc: Client<typeof UserSecrets>,
  client: pg.PoolClient,
  row: UserSecretRow,
  logger: Logger | undefined,
): Promise<void> {
  try {
    const write = await hostWrite(client, row, false);
    await deleteSecret(grpc, { userId: row.user_id, name: row.name }, write, CLEANUP_TIMEOUT_MS);
  } catch {
    // Best effort: the next write of the host rewrites its index from the database.
    logger?.warn({ userId: row.user_id }, 'cleanup after a timed-out secret write failed');
  }
}

/**
 * Whether a failed PutSecret may still have written the credential: every gateway failure whose
 * outcome is not definitely known (timeouts, unavailable, or transport/internal errors). Failures
 * where the gateway rejected the write before mutating Vault (`invalid`, `conflict`, or a stale
 * `Aborted` generation) never trigger cleanup so a stale write cannot delete a newer credential.
 */
function outcomeUnknown(err: unknown): boolean {
  return err instanceof GatewayFailure && !err.outcomeKnown;
}

/**
 * Store a row's value in Vault through the gateway. When the call fails with an unknown outcome
 * (anything but `invalid` or `conflict`, a timeout included) and the row has no value in Vault yet
 * (`fresh`: just created, or still pending), the credential the call may have written is deleted again; the caller's transaction still rolls back on the rethrown failure.
 * @param grpc - UserSecrets client.
 * @param client - the client of the transaction, holding the host lock.
 * @param at - the locked row, the value to store, and whether the row had no value in Vault before.
 * @param logger - receives a warning when the cleanup fails.
 */
export async function putSecretOrClean(
  grpc: Client<typeof UserSecrets>,
  client: pg.PoolClient,
  at: { row: UserSecretRow; given: SetSecretValueRequest; fresh: boolean },
  logger?: Logger,
): Promise<void> {
  try {
    await putSecret(grpc, at.row, at.given, await hostWrite(client, at.row, true));
  } catch (err) {
    if (at.fresh && outcomeUnknown(err)) await cleanUp(grpc, client, at.row, logger);
    throw err;
  }
}

/**
 * Store the value of a pending or set secret; the row stays as it was when the store fails. A
 * failure with an unknown outcome on a pending row (no value in Vault before) deletes what the call may have written.
 * @param client - a client running under the user's RLS context, inside its transaction.
 * @param grpc - UserSecrets client.
 * @param at - the user, the secret id and the body.
 * @param logger - receives a warning when the cleanup fails.
 * @returns the updated row, or the refusal.
 */
export async function replaceValue(
  client: pg.PoolClient,
  grpc: Client<typeof UserSecrets>,
  at: { userId: string; id: string; body: SetSecretValueRequest },
  logger?: Logger,
): Promise<UserSecretRow | Refusal> {
  const row = await lockLiveSecret(client, at.userId, at.id);
  if (typeof row === 'string') return row;
  const bad = misfit(row, at.body);
  if (bad !== undefined) return bad;
  const fresh = row.status === 'pending';
  await putSecretOrClean(grpc, client, { row, given: at.body, fresh }, logger);
  return markValueStored(client, row);
}
