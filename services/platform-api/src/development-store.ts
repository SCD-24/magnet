import {
  DEV_SETTING_KEYS,
  DEV_SETTINGS,
  DEV_STANDARDS_KEY,
  DevSettingsView,
  type DevSettingKey,
  type DevSettingScope,
  type DevSettingSpec,
} from '@magnet/api-contract/dev-settings';
import { emptyStandards, type DevStandardsDoc } from '@magnet/api-contract/dev-standards';
import { withUserContext } from '@magnet/db';
import type pg from 'pg';

export type DevSettingsCatalogue = Readonly<Record<DevSettingKey, DevSettingSpec>>;

export interface DevSettingsWrite {
  scope: DevSettingScope;
  scopeId: string;
  set: Partial<Record<DevSettingKey, unknown>>;
  clear: DevSettingKey[];
}

const READ_SQL = 'SELECT runtime.dev_settings_for($1, $2) AS r';
const ROLE_SQL = 'SET LOCAL ROLE platform_api_plans';
const PUT_SQL = 'SELECT runtime.dev_setting_put($1, $2, $3::jsonb, $4::jsonb) AS r';
const STANDARDS_READ_SQL = `SELECT value FROM runtime.dev_setting
  WHERE scope = $1 AND scope_id = $2 AND key = '${DEV_STANDARDS_KEY}'`;
const LOCK_SQL = `SELECT pg_advisory_xact_lock(hashtextextended(
  'dev_setting:' || current_setting('app.user_id', true) || ':' || $1::text || ':' || $2::text, 0))`;

function onlyOn(raw: unknown, catalogue: DevSettingsCatalogue): DevSettingsView {
  const all = (raw ?? {}) as Record<string, unknown>;
  const values = Object.fromEntries(
    DEV_SETTING_KEYS.filter((key) => catalogue[key].on && all[key] !== undefined).map((key) => [
      key,
      all[key],
    ]),
  );
  return DevSettingsView.parse({ values });
}

export async function readDevSettings(
  c: pg.ClientBase,
  agentId: string | null,
  repoKey: string | null,
  catalogue: DevSettingsCatalogue = DEV_SETTINGS,
): Promise<DevSettingsView> {
  const row = (await c.query<{ r: unknown }>(READ_SQL, [agentId, repoKey])).rows[0];
  return onlyOn(row?.r, catalogue);
}

export function loadDevSettings(
  pool: pg.Pool,
  userId: string,
  agentId: string | null,
  repoKey: string | null,
  catalogue: DevSettingsCatalogue = DEV_SETTINGS,
): Promise<DevSettingsView> {
  return withUserContext(pool, userId, (c) => readDevSettings(c, agentId, repoKey, catalogue));
}

export async function lockDevSettings(
  c: pg.ClientBase,
  scope: DevSettingScope,
  scopeId: string,
): Promise<void> {
  await c.query(LOCK_SQL, [scope, scopeId]);
}

export async function putDevSettings(c: pg.ClientBase, write: DevSettingsWrite): Promise<void> {
  await c.query(ROLE_SQL);
  const params = [
    write.scope,
    write.scopeId,
    JSON.stringify(write.set),
    JSON.stringify(write.clear),
  ];
  await c.query(PUT_SQL, params);
}

export async function readStandards(
  c: pg.ClientBase,
  scope: 'user' | 'agent',
  scopeId: string,
): Promise<unknown> {
  return (await c.query<{ value: unknown }>(STANDARDS_READ_SQL, [scope, scopeId])).rows[0]?.value;
}

export async function putStandards(
  c: pg.ClientBase,
  scope: 'user' | 'agent',
  scopeId: string,
  doc: DevStandardsDoc,
): Promise<void> {
  const empty = emptyStandards(doc);
  const set = empty ? {} : { [DEV_STANDARDS_KEY]: doc };
  const clear = empty ? [DEV_STANDARDS_KEY] : [];
  await c.query(ROLE_SQL);
  await c.query(PUT_SQL, [scope, scopeId, JSON.stringify(set), JSON.stringify(clear)]);
}
