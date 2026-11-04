import type pg from 'pg';

/** How a stored secret is attached to a request. */
export type SecretScheme = 'bearer' | 'basic' | 'header';

/** Lifecycle of a secret row: asked for, value stored in Vault, or withdrawn. */
export type SecretStatus = 'pending' | 'set' | 'revoked';

/** One row of runtime.user_secret. The value itself lives only in Vault, never here. */
export interface UserSecretRow {
  id: string;
  user_id: string;
  name: string;
  host: string;
  scheme: SecretScheme;
  header: string | null;
  username: string | null;
  status: SecretStatus;
  reason: string | null;
  requested_by_agent: string | null;
  task_id: string | null;
  created_at: Date;
  updated_at: Date;
  set_at: Date | null;
}

/** Fields of a pending secret request. */
export interface InsertSecretRequestInput {
  userId: string;
  name: string;
  host: string;
  scheme: SecretScheme;
  header?: string | null;
  username?: string | null;
  reason?: string | null;
  requestedByAgent?: string | null;
  taskId?: string | null;
}

const COLUMNS = `id, user_id, name, host, scheme, header, username, status, reason,
  requested_by_agent, task_id, created_at, updated_at, set_at`;
const INSERT_SQL = `INSERT INTO runtime.user_secret
  (user_id, name, host, scheme, header, username, reason, requested_by_agent, task_id)
  VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING ${COLUMNS}`;
const LIST_SQL = `SELECT ${COLUMNS} FROM runtime.user_secret
  WHERE user_id = $1 ORDER BY created_at, name`;
const GET_SQL = `SELECT ${COLUMNS} FROM runtime.user_secret WHERE user_id = $1 AND id = $2`;
const MARK_SET_SQL = `UPDATE runtime.user_secret SET status = 'set', set_at = now(), updated_at = now()
  WHERE user_id = $1 AND id = $2 AND status = 'pending' RETURNING ${COLUMNS}`;
const MARK_REVOKED_SQL = `UPDATE runtime.user_secret SET status = 'revoked', updated_at = now()
  WHERE user_id = $1 AND id = $2 AND status <> 'revoked' RETURNING ${COLUMNS}`;

/**
 * Insert a pending secret request. Fails with a unique violation (23505) when the user already
 * has a secret of that name, or a live one for that host. Needs INSERT on runtime.user_secret.
 * @param client - client scoped to the user (`withUserContext`).
 * @param input - the request fields; optional ones default to null.
 * @returns the new row.
 */
export async function insertSecretRequest(
  client: pg.PoolClient | pg.Client,
  input: InsertSecretRequestInput,
): Promise<UserSecretRow> {
  const res = await client.query<UserSecretRow>(INSERT_SQL, [
    input.userId,
    input.name,
    input.host,
    input.scheme,
    input.header ?? null,
    input.username ?? null,
    input.reason ?? null,
    input.requestedByAgent ?? null,
    input.taskId ?? null,
  ]);
  return res.rows[0]!;
}

/**
 * Every secret of a user, oldest first.
 * @param client - client scoped to the user.
 * @param userId - tenant id.
 */
export async function listUserSecrets(
  client: pg.PoolClient | pg.Client,
  userId: string,
): Promise<UserSecretRow[]> {
  return (await client.query<UserSecretRow>(LIST_SQL, [userId])).rows;
}

/**
 * One secret of a user by id.
 * @param client - client scoped to the user.
 * @param userId - tenant id.
 * @param id - the secret row id.
 * @returns the row, or null when it is unknown or belongs to another user.
 */
export async function getUserSecret(
  client: pg.PoolClient | pg.Client,
  userId: string,
  id: string,
): Promise<UserSecretRow | null> {
  return (await client.query<UserSecretRow>(GET_SQL, [userId, id])).rows[0] ?? null;
}

/**
 * Mark a pending secret as set (its value is now in Vault). Needs UPDATE on runtime.user_secret.
 * @param client - client scoped to the user.
 * @param userId - tenant id.
 * @param id - the secret row id.
 * @returns the updated row, or null when no pending row matches.
 */
export async function markSecretSet(
  client: pg.PoolClient | pg.Client,
  userId: string,
  id: string,
): Promise<UserSecretRow | null> {
  return (await client.query<UserSecretRow>(MARK_SET_SQL, [userId, id])).rows[0] ?? null;
}

/**
 * Mark a secret as revoked, which frees its host for a new secret. Needs UPDATE on
 * runtime.user_secret.
 * @param client - client scoped to the user.
 * @param userId - tenant id.
 * @param id - the secret row id.
 * @returns the updated row, or null when no live row matches.
 */
export async function markSecretRevoked(
  client: pg.PoolClient | pg.Client,
  userId: string,
  id: string,
): Promise<UserSecretRow | null> {
  return (await client.query<UserSecretRow>(MARK_REVOKED_SQL, [userId, id])).rows[0] ?? null;
}
