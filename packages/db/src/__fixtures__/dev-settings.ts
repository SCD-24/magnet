import type pg from 'pg';
import { asOwner } from './plan.js';

type Row = Record<string, unknown>;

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
