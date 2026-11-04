import type { SecretSummary } from '@magnet/api-contract/secrets';
import { insertSecretRequest, markSecretRevoked, markSecretSet } from '@magnet/db';
import type { SecretScheme, SecretStatus, UserSecretRow } from '@magnet/db';
import type pg from 'pg';

/** Fields of a secret created directly by its owner; the value is not one of them. */
export interface NewSecret {
  name: string;
  host: string;
  scheme: SecretScheme;
  header?: string | undefined;
  username?: string | undefined;
}

const COLUMNS = `id, user_id, name, host, scheme, header, username, status, reason,
  requested_by_agent, task_id, created_at, updated_at, set_at`;
const LOCK_SQL = `SELECT ${COLUMNS} FROM runtime.user_secret
  WHERE user_id = $1 AND id = $2 FOR UPDATE`;
const REPLACE_SQL = `UPDATE runtime.user_secret SET status = 'set', set_at = now(),
  updated_at = now() WHERE user_id = $1 AND id = $2 AND status = 'set' RETURNING ${COLUMNS}`;

/**
 * A row as the API lists it. The row never holds the value, so none can leak through here.
 * @param row - the stored row.
 */
export function toSummary(row: UserSecretRow): SecretSummary {
  return {
    id: row.id,
    name: row.name,
    host: row.host,
    scheme: row.scheme,
    status: row.status,
    reason: row.reason,
    requestedByAgent: row.requested_by_agent,
    taskId: row.task_id,
    createdAt: row.created_at.toISOString(),
    setAt: row.set_at?.toISOString() ?? null,
  };
}

/**
 * Keep the rows with the given status and task.
 * @param rows - the caller's rows.
 * @param status - keep only this status when given.
 * @param taskId - keep only this task's rows when given.
 */
export function filterSecrets(
  rows: UserSecretRow[],
  status: SecretStatus | undefined,
  taskId: string | undefined,
): UserSecretRow[] {
  return rows.filter(
    (r) =>
      (status === undefined || r.status === status) &&
      (taskId === undefined || r.task_id === taskId),
  );
}

/**
 * Read one of the user's secrets and lock it until the transaction ends, so a concurrent revoke
 * or replace waits for this one.
 * @param client - a client running under the user's RLS context, inside its transaction.
 * @param userId - tenant id.
 * @param id - the secret row id (a uuid).
 * @returns the row, or null when it is unknown or another user's.
 */
export async function lockUserSecret(
  client: pg.PoolClient,
  userId: string,
  id: string,
): Promise<UserSecretRow | null> {
  return (await client.query<UserSecretRow>(LOCK_SQL, [userId, id])).rows[0] ?? null;
}

/**
 * Insert a secret as already set. The caller then stores the value and lets the transaction
 * roll back when that fails: the role has no DELETE, so a rollback is the only way to undo this.
 * @param client - a client running under the user's RLS context, inside its transaction.
 * @param userId - tenant id.
 * @param input - the secret's metadata.
 * @returns the new row.
 */
export async function insertSetSecret(
  client: pg.PoolClient,
  userId: string,
  input: NewSecret,
): Promise<UserSecretRow> {
  const { name, host, scheme } = input;
  const header = input.header ?? null;
  const username = input.username ?? null;
  const pending = await insertSecretRequest(client, {
    ...{ userId, name, host, scheme },
    ...{ header, username },
  });
  const set = await markSecretSet(client, userId, pending.id);
  return set ?? pending;
}

/**
 * Mark a pending or already set secret as set now, once its value is in Vault.
 * @param client - a client running under the user's RLS context.
 * @param row - the locked row; not revoked.
 * @returns the updated row.
 */
export async function markValueStored(
  client: pg.PoolClient,
  row: UserSecretRow,
): Promise<UserSecretRow> {
  if (row.status === 'pending') return (await markSecretSet(client, row.user_id, row.id)) ?? row;
  return (await client.query<UserSecretRow>(REPLACE_SQL, [row.user_id, row.id])).rows[0] ?? row;
}

/**
 * Mark a secret revoked. A row that is already revoked is returned unchanged.
 * @param client - a client running under the user's RLS context.
 * @param row - the locked row.
 * @returns the revoked row.
 */
export async function markRevoked(
  client: pg.PoolClient,
  row: UserSecretRow,
): Promise<UserSecretRow> {
  return (await markSecretRevoked(client, row.user_id, row.id)) ?? row;
}
