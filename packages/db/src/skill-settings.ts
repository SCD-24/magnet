import type pg from 'pg';

/** Who wrote a runtime.skill_setting row: the user, or an agent setup. */
export type SkillSettingSource = 'user' | 'setup';

/** One row of runtime.skill_setting: a skill on or off for one agent, or the user's default. */
export interface SkillSettingRow {
  /** The agent the row is for; null for the user's default for every agent. */
  agentId: string | null;
  key: string;
  enabled: boolean;
  source: SkillSettingSource;
}

/** The conflict target of the unique index skill_setting_user_agent_key (migration 0175). */
const CONFLICT = `ON CONFLICT (user_id, (COALESCE(agent_id::text, '')), skill_key)`;

const SET_AGENT_SQL = `INSERT INTO runtime.skill_setting (user_id, agent_id, skill_key, enabled, source)
  VALUES ($1, $2, $3, $4, 'user')
  ${CONFLICT} DO UPDATE SET enabled = EXCLUDED.enabled, source = 'user', updated_at = now()`;
const SET_DEFAULT_SQL = `INSERT INTO runtime.skill_setting (user_id, agent_id, skill_key, enabled, source)
  VALUES ($1, NULL, $2, $3, 'user')
  ${CONFLICT} DO UPDATE SET enabled = EXCLUDED.enabled, source = 'user', updated_at = now()`;
const CLEAR_AGENT_SQL = `DELETE FROM runtime.skill_setting
  WHERE user_id = $1 AND agent_id = $2 AND skill_key = $3`;
const CLEAR_DEFAULT_SQL = `DELETE FROM runtime.skill_setting
  WHERE user_id = $1 AND agent_id IS NULL AND skill_key = $2`;
const CLEAR_SETUP_SQL = `DELETE FROM runtime.skill_setting
  WHERE user_id = $1 AND agent_id = $2 AND source = 'setup'
    AND NOT (skill_key = ANY($3::text[]))`;
const INSERT_SETUP_SQL = `INSERT INTO runtime.skill_setting (user_id, agent_id, skill_key, enabled, source)
  SELECT $1, $2, k, true, 'setup' FROM unnest($3::text[]) AS k
  ${CONFLICT} DO NOTHING`;
const DELETE_KEY_SQL = `DELETE FROM runtime.skill_setting WHERE user_id = $1 AND skill_key = $2`;
const ROWS_SQL = `SELECT agent_id, skill_key, enabled, source FROM runtime.skill_setting
  WHERE user_id = $1 AND (agent_id IS NULL OR agent_id = $2::public.ulid)
  ORDER BY agent_id NULLS FIRST, skill_key`;

/**
 * Switch one skill on or off for one agent. The row becomes the user's (source 'user') even when
 * an agent setup wrote it. The client must run under the user's RLS context (`withUserContext`).
 * @param client - client scoped to the user.
 * @param userId - tenant ULID.
 * @param agentId - the agent's ULID.
 * @param key - the skill key.
 * @param enabled - the new value.
 */
export async function setAgentSkillSetting(
  client: pg.PoolClient,
  userId: string,
  agentId: string,
  key: string,
  enabled: boolean,
): Promise<void> {
  await client.query(SET_AGENT_SQL, [userId, agentId, key, enabled]);
}

/**
 * Remove one agent's row for one skill (whoever wrote it), so the agent follows the user's
 * default again.
 * @param client - client scoped to the user (see {@link setAgentSkillSetting}).
 * @param userId - tenant ULID.
 * @param agentId - the agent's ULID.
 * @param key - the skill key.
 * @returns true when a row was removed.
 */
export async function clearAgentSkillSetting(
  client: pg.PoolClient,
  userId: string,
  agentId: string,
  key: string,
): Promise<boolean> {
  const res = await client.query(CLEAR_AGENT_SQL, [userId, agentId, key]);
  return (res.rowCount ?? 0) > 0;
}

/**
 * Set the user's default for one skill, for every agent without a row of its own.
 * @param client - client scoped to the user (see {@link setAgentSkillSetting}).
 * @param userId - tenant ULID.
 * @param key - the skill key.
 * @param enabled - the new default.
 */
export async function setUserSkillDefault(
  client: pg.PoolClient,
  userId: string,
  key: string,
  enabled: boolean,
): Promise<void> {
  await client.query(SET_DEFAULT_SQL, [userId, key, enabled]);
}

/**
 * Remove the user's default for one skill, so agents fall back to the built-in default.
 * @param client - client scoped to the user (see {@link setAgentSkillSetting}).
 * @param userId - tenant ULID.
 * @param key - the skill key.
 * @returns true when a default row was removed.
 */
export async function clearUserSkillDefault(
  client: pg.PoolClient,
  userId: string,
  key: string,
): Promise<boolean> {
  const res = await client.query(CLEAR_DEFAULT_SQL, [userId, key]);
  return (res.rowCount ?? 0) > 0;
}

/**
 * Replace the skills an agent setup switched on: its 'setup' rows are removed except those of the
 * `keep` keys, then each key is switched on as a 'setup' row unless the agent already has a row
 * for it. A row the user wrote (on or off) and a kept row are never overwritten.
 * @param client - client scoped to the user (see {@link setAgentSkillSetting}).
 * @param userId - tenant ULID.
 * @param agentId - the agent's ULID.
 * @param keys - the skill keys the setup switches on.
 * @param keep - skill keys whose 'setup' rows stay as they are.
 */
export async function replaceSetupSkills(
  client: pg.PoolClient,
  userId: string,
  agentId: string,
  keys: readonly string[],
  keep: readonly string[] = [],
): Promise<void> {
  await client.query(CLEAR_SETUP_SQL, [userId, agentId, [...keep]]);
  if (keys.length > 0) await client.query(INSERT_SETUP_SQL, [userId, agentId, [...keys]]);
}

/**
 * Remove the rows an agent setup wrote for one agent, except those of the `keep` keys; the user's
 * rows stay.
 * @param client - client scoped to the user (see {@link setAgentSkillSetting}).
 * @param userId - tenant ULID.
 * @param agentId - the agent's ULID.
 * @param keep - skill keys whose 'setup' rows stay as they are.
 */
export async function clearSetupSkills(
  client: pg.PoolClient,
  userId: string,
  agentId: string,
  keep: readonly string[] = [],
): Promise<void> {
  await client.query(CLEAR_SETUP_SQL, [userId, agentId, [...keep]]);
}

/**
 * Remove every row of one skill key: the user's default and every agent's row (a deleted custom
 * skill).
 * @param client - client scoped to the user (see {@link setAgentSkillSetting}).
 * @param userId - tenant ULID.
 * @param key - the skill key.
 */
export async function deleteSkillSettings(
  client: pg.PoolClient,
  userId: string,
  key: string,
): Promise<void> {
  await client.query(DELETE_KEY_SQL, [userId, key]);
}

interface StoredSettingRow {
  agent_id: string | null;
  skill_key: string;
  enabled: boolean;
  source: SkillSettingSource;
}

/**
 * The user's default rows, plus the rows of one agent when `agentId` is given.
 * @param client - client scoped to the user (see {@link setAgentSkillSetting}).
 * @param userId - tenant ULID.
 * @param agentId - the agent's ULID; omitted, only the user's default rows.
 * @returns default rows first, then the agent's, each by key.
 */
export async function skillSettingRows(
  client: pg.PoolClient,
  userId: string,
  agentId?: string,
): Promise<SkillSettingRow[]> {
  const res = await client.query<StoredSettingRow>(ROWS_SQL, [userId, agentId ?? null]);
  return res.rows.map((r) => {
    return { agentId: r.agent_id, key: r.skill_key, enabled: r.enabled, source: r.source };
  });
}
