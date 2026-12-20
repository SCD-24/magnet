import type { UserSecretRow } from '@magnet/db';
import type { SetSecretValueRequest } from '@magnet/api-contract/secrets';
import type { Client } from '@connectrpc/connect';
import type { UserSecrets } from '@magnet/guard-proto';
import type { Logger } from '@magnet/service-kit';
import type pg from 'pg';
import { GatewayFailure, deleteSecret, misfit, putSecret } from './secrets-gateway.js';
import type { Refusal } from './secrets-gateway.js';
import { hostWrite, lockLiveSecret, markValueStored } from './secrets-store.js';

export const CLEANUP_TIMEOUT_MS = 3_000;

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
    logger?.warn({ userId: row.user_id }, 'cleanup after a timed-out secret write failed');
  }
}

function outcomeUnknown(err: unknown): boolean {
  return err instanceof GatewayFailure && !err.outcomeKnown;
}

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
