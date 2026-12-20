import type pg from 'pg';

export type SkillSettingSource = 'user' | 'setup';

export interface SkillSettingRow {
  agentId: string | null;
  key: string;
  enabled: boolean;
  source: SkillSettingSource;
}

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

export async function setAgentSkillSetting(
  client: pg.PoolClient,
  userId: string,
  agentId: string,
  key: string,
  enabled: boolean,
): Promise<void> {
  await client.query(SET_AGENT_SQL, [userId, agentId, key, enabled]);
}

export async function clearAgentSkillSetting(
  client: pg.PoolClient,
  userId: string,
  agentId: string,
  key: string,
): Promise<boolean> {
  const res = await client.query(CLEAR_AGENT_SQL, [userId, agentId, key]);
  return (res.rowCount ?? 0) > 0;
}

export async function setUserSkillDefault(
  client: pg.PoolClient,
  userId: string,
  key: string,
  enabled: boolean,
): Promise<void> {
  await client.query(SET_DEFAULT_SQL, [userId, key, enabled]);
}

export async function clearUserSkillDefault(
  client: pg.PoolClient,
  userId: string,
  key: string,
): Promise<boolean> {
  const res = await client.query(CLEAR_DEFAULT_SQL, [userId, key]);
  return (res.rowCount ?? 0) > 0;
}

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

export async function clearSetupSkills(
  client: pg.PoolClient,
  userId: string,
  agentId: string,
  keep: readonly string[] = [],
): Promise<void> {
  await client.query(CLEAR_SETUP_SQL, [userId, agentId, [...keep]]);
}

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
