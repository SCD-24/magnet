import type pg from 'pg';
import { asOwner } from './plan.js';

/** Shared helpers of the DB-gated tests: rows of the dev setting store runtime.dev_setting. */

type Row = Record<string, unknown>;

/**
 * Upserts one row of runtime.dev_setting as the owner under `user`, inside the caller's
 * transaction. The value is sent as JSON.
 * @param c the client holding the transaction
 * @param user the tenant
 * @param scope 'user', 'agent' or 'repo'
 * @param scopeId the agent id or repository key; '' for scope 'user'
 * @param key the setting key
 * @param value the value, stored as jsonb
 * @returns the written row
 */
export async function putDevSetting(
  c: pg.Client,
  user: string,
  scope: string,
  scopeId: string,
  key: string,
  value: unknown,
): Promise<Row> {
  const sql = `INSERT INTO runtime.dev_setting (user_id, scope, scope_id, key, value)
    VALUES ($1, $2, $3, $4, $5::jsonb)
    ON CONFLICT (user_id, scope, scope_id, key) DO UPDATE SET value = EXCLUDED.value
    RETURNING *`;
  return (await asOwner(c, user, sql, [user, scope, scopeId, key, JSON.stringify(value)]))[0]!;
}

/**
 * Deletes one row of runtime.dev_setting as the owner under `user`; none is not an error.
 * @param c the client holding the transaction
 * @param user the tenant
 * @param scope 'user', 'agent' or 'repo'
 * @param scopeId the agent id or repository key; '' for scope 'user'
 * @param key the setting key
 */
export async function clearDevSetting(
  c: pg.Client,
  user: string,
  scope: string,
  scopeId: string,
  key: string,
): Promise<void> {
  const sql = `DELETE FROM runtime.dev_setting
    WHERE user_id = $1 AND scope = $2 AND scope_id = $3 AND key = $4`;
  await asOwner(c, user, sql, [user, scope, scopeId, key]);
}

/**
 * Reads the value of one row of runtime.dev_setting as the owner under `user`.
 * @param c the client holding the transaction
 * @param user the tenant
 * @param scope 'user', 'agent' or 'repo'
 * @param scopeId the agent id or repository key; '' for scope 'user'
 * @param key the setting key
 * @returns the stored JSON value; undefined when there is no row
 */
export async function readDevSetting(
  c: pg.Client,
  user: string,
  scope: string,
  scopeId: string,
  key: string,
): Promise<unknown> {
  const sql = `SELECT value FROM runtime.dev_setting
    WHERE user_id = $1 AND scope = $2 AND scope_id = $3 AND key = $4`;
  return (await asOwner<{ value: unknown }>(c, user, sql, [user, scope, scopeId, key]))[0]?.value;
}
