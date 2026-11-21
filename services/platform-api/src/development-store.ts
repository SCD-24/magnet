/**
 * The SQL of the development settings routes (development.ts). Reads call
 * `runtime.dev_settings_for` (migration 0207) on a client inside the caller's user context: the
 * login inherits platform_api_plans, so no role switch is needed. The one write calls
 * `runtime.dev_setting_put` (migration 0208) as platform_api_plans; both functions take the user
 * from app.user_id. A key that is not on in the catalogue is cut from every view. Parameterised
 * SQL only.
 */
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

/** A catalogue as the routes read it: one spec per key. */
export type DevSettingsCatalogue = Readonly<Record<DevSettingKey, DevSettingSpec>>;

/** One write of one scope: the values to set and the keys to clear. */
export interface DevSettingsWrite {
  scope: DevSettingScope;
  /** '' for the user, the agent id, or the repo key. */
  scopeId: string;
  /** The values, each already checked against its key's schema by the caller. */
  set: Partial<Record<DevSettingKey, unknown>>;
  clear: DevSettingKey[];
}

const READ_SQL = 'SELECT runtime.dev_settings_for($1, $2) AS r';
const ROLE_SQL = 'SET LOCAL ROLE platform_api_plans';
const PUT_SQL = 'SELECT runtime.dev_setting_put($1, $2, $3::jsonb, $4::jsonb) AS r';
const STANDARDS_READ_SQL = `SELECT value FROM runtime.dev_setting
  WHERE scope = $1 AND scope_id = $2 AND key = '${DEV_STANDARDS_KEY}'`;
/** The scope's advisory lock, the same key `runtime.dev_setting_put` (migration 0208) takes. */
const LOCK_SQL = `SELECT pg_advisory_xact_lock(hashtextextended(
  'dev_setting:' || current_setting('app.user_id', true) || ':' || $1::text || ':' || $2::text, 0))`;

/** The stored answer cut down to the keys that are on, in catalogue order. */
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

/**
 * The effective development settings: per key the agent row, else the user row, else the default,
 * each with its source.
 * @param c - a client inside the caller's user context.
 * @param agentId - the agent, or null for the user level.
 * @param repoKey - the repository key a repo-scoped key reads, or null.
 * @param catalogue - which keys are on; the shipped catalogue by default.
 */
export async function readDevSettings(
  c: pg.ClientBase,
  agentId: string | null,
  repoKey: string | null,
  catalogue: DevSettingsCatalogue = DEV_SETTINGS,
): Promise<DevSettingsView> {
  const row = (await c.query<{ r: unknown }>(READ_SQL, [agentId, repoKey])).rows[0];
  return onlyOn(row?.r, catalogue);
}

/**
 * {@link readDevSettings} in its own transaction as `userId`.
 * @param pool - main pool.
 * @param userId - authenticated caller.
 * @param agentId - the agent, or null for the user level.
 * @param repoKey - the repository key a repo-scoped key reads, or null.
 * @param catalogue - which keys are on; the shipped catalogue by default.
 */
export function loadDevSettings(
  pool: pg.Pool,
  userId: string,
  agentId: string | null,
  repoKey: string | null,
  catalogue: DevSettingsCatalogue = DEV_SETTINGS,
): Promise<DevSettingsView> {
  return withUserContext(pool, userId, (c) => readDevSettings(c, agentId, repoKey, catalogue));
}

/**
 * Take the advisory lock of one scope of the caller until the end of the caller's transaction: the
 * key `runtime.dev_setting_put` takes before it writes the scope, so a read after it sees every
 * write of the scope that committed before and none can commit until this transaction ends. The
 * lock is re-entrant, so the later take inside `runtime.dev_setting_put` passes at once.
 * @param c - a client inside the caller's user context.
 * @param scope - the scope.
 * @param scopeId - '' for the user, the agent id, or the repo key.
 */
export async function lockDevSettings(
  c: pg.ClientBase,
  scope: DevSettingScope,
  scopeId: string,
): Promise<void> {
  await c.query(LOCK_SQL, [scope, scopeId]);
}

/**
 * Set and clear keys of one scope through `runtime.dev_setting_put` as platform_api_plans. The
 * role switch lasts until the end of the caller's transaction. A refusal (`setting_scope`,
 * `setting_invalid`, `setting_cap`) is raised as SQLSTATE P0001 with the code as message.
 * @param c - a client inside the caller's user context.
 * @param write - scope, scope id, values to set and keys to clear.
 */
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

/**
 * The stored standards value of one scope, as stored (the caller checks it with `DevStandardsDoc`).
 * Read under the caller's row-level security.
 * @param c - a client inside the caller's user context.
 * @param scope - 'user' or 'agent'.
 * @param scopeId - '' for the user, or the agent id.
 * @returns the value, or undefined when the scope has none.
 */
export async function readStandards(
  c: pg.ClientBase,
  scope: 'user' | 'agent',
  scopeId: string,
): Promise<unknown> {
  return (await c.query<{ value: unknown }>(STANDARDS_READ_SQL, [scope, scopeId])).rows[0]?.value;
}

/**
 * Store the standards document of one scope as the reserved setting `standards` through
 * `runtime.dev_setting_put`, as platform_api_plans; a document that sets nothing clears the row.
 * @param c - a client inside the caller's user context.
 * @param scope - 'user' or 'agent'.
 * @param scopeId - '' for the user, or the agent id (the caller checked it is theirs).
 * @param doc - a document already checked with `DevStandardsDoc`.
 */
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
