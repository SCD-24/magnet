import { MAX_CUSTOM_SKILLS, builtinSkill, skillKeyFromName } from '@magnet/api-contract/skills';
import type { AgentSkill, BuiltinSkill, Skill, SkillBody } from '@magnet/api-contract/skills';
import { agentSkills } from '@magnet/db';
import type pg from 'pg';

/** Why a custom skill could not be added. */
export type CreateRefusal = 'invalid_name' | 'name_taken' | 'limit';

const UPSERT_OVERRIDE_SQL = `INSERT INTO runtime.user_skills
  (user_id, key, builtin, name, description, instructions) VALUES ($1, $2, true, $3, $4, $5)
  ON CONFLICT (user_id, key) DO UPDATE SET name = excluded.name,
  description = excluded.description, instructions = excluded.instructions, updated_at = now()`;
const INSERT_CUSTOM_SQL = `INSERT INTO runtime.user_skills
  (user_id, key, builtin, name, description, instructions) VALUES ($1, $2, false, $3, $4, $5)
  ON CONFLICT (user_id, key) DO NOTHING`;
const UPDATE_CUSTOM_SQL = `UPDATE runtime.user_skills
  SET name = $3, description = $4, instructions = $5, updated_at = now()
  WHERE user_id = $1 AND key = $2 AND NOT builtin`;
const COUNT_CUSTOM_SQL = `SELECT count(*)::int AS n FROM runtime.user_skills
  WHERE user_id = $1 AND NOT builtin`;
const DELETE_SQL = 'DELETE FROM runtime.user_skills WHERE user_id = $1 AND key = $2';
const RESET_SQL = 'DELETE FROM runtime.user_skills WHERE user_id = $1 AND builtin';
const DROP_OPTOUTS_SQL = `DELETE FROM runtime.agent_skill_optouts
  WHERE user_id = $1 AND skill_key = $2`;
const OPT_OUT_SQL = `INSERT INTO runtime.agent_skill_optouts (user_id, agent_id, skill_key)
  VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`;
const OPT_IN_SQL = `DELETE FROM runtime.agent_skill_optouts
  WHERE user_id = $1 AND agent_id = $2 AND skill_key = $3`;
const LOCK_SQL = 'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))';

const texts = (b: SkillBody) => [b.name, b.description, b.instructions];

/**
 * Store the user's override of a built-in skill.
 * @param client - a client running under the user's RLS context.
 * @param userId - tenant ULID.
 * @param def - the built-in skill.
 * @param body - the override texts.
 */
export async function saveOverride(
  client: pg.PoolClient,
  userId: string,
  def: BuiltinSkill,
  body: SkillBody,
): Promise<Skill> {
  await client.query(UPSERT_OVERRIDE_SQL, [userId, def.key, ...texts(body)]);
  return { key: def.key, builtin: true, customized: true, ...body };
}

/**
 * Add a custom skill keyed by its name, under a per-user transaction lock so concurrent adds
 * cannot pass the limit together.
 * @param client - a client running under the user's RLS context, inside its transaction.
 * @param userId - tenant ULID.
 * @param body - the skill texts.
 * @returns the new skill, or why it was refused.
 */
export async function createCustom(
  client: pg.PoolClient,
  userId: string,
  body: SkillBody,
): Promise<Skill | CreateRefusal> {
  const key = skillKeyFromName(body.name);
  if (key === undefined) return 'invalid_name';
  if (builtinSkill(key) !== undefined) return 'name_taken';
  await client.query(LOCK_SQL, [`skills:${userId}`]);
  const counted = await client.query<{ n: number }>(COUNT_CUSTOM_SQL, [userId]);
  if ((counted.rows[0]?.n ?? 0) >= MAX_CUSTOM_SKILLS) return 'limit';
  const res = await client.query(INSERT_CUSTOM_SQL, [userId, key, ...texts(body)]);
  if ((res.rowCount ?? 0) === 0) return 'name_taken';
  return { key, builtin: false, customized: false, ...body };
}

/**
 * Replace a custom skill's texts; its key stays.
 * @param client - a client running under the user's RLS context.
 * @param userId - tenant ULID.
 * @param key - custom key.
 * @param body - the new texts.
 * @returns the skill, or undefined when the user has no custom skill with that key.
 */
export async function updateCustom(
  client: pg.PoolClient,
  userId: string,
  key: string,
  body: SkillBody,
): Promise<Skill | undefined> {
  const res = await client.query(UPDATE_CUSTOM_SQL, [userId, key, ...texts(body)]);
  if ((res.rowCount ?? 0) === 0) return undefined;
  return { key, builtin: false, customized: false, ...body };
}

/**
 * Delete one row: a built-in key's override (reset to default) or a custom skill together with
 * its per-agent opt-outs.
 * @param client - a client running under the user's RLS context.
 * @param userId - tenant ULID.
 * @param key - the skill key.
 * @returns whether a row was deleted.
 */
export async function deleteSkill(
  client: pg.PoolClient,
  userId: string,
  key: string,
): Promise<boolean> {
  const deleted = ((await client.query(DELETE_SQL, [userId, key])).rowCount ?? 0) > 0;
  if (deleted && builtinSkill(key) === undefined) {
    await client.query(DROP_OPTOUTS_SQL, [userId, key]);
  }
  return deleted;
}

/**
 * Delete every override of a built-in skill; custom skills and opt-outs stay.
 * @param client - a client running under the user's RLS context.
 * @param userId - tenant ULID.
 */
export async function resetBuiltins(client: pg.PoolClient, userId: string): Promise<void> {
  await client.query(RESET_SQL, [userId]);
}

/**
 * Switch one skill on or off for one agent.
 * @param client - a client running under the user's RLS context.
 * @param userId - tenant ULID.
 * @param agentId - the agent's ULID (its ownership already checked).
 * @param key - the skill key.
 * @param enabled - false writes the opt-out row, true deletes it.
 * @returns the agent's skill, or undefined when the user has no skill with that key.
 */
export async function setAgentSkill(
  client: pg.PoolClient,
  userId: string,
  agentId: string,
  key: string,
  enabled: boolean,
): Promise<AgentSkill | undefined> {
  const skill = (await agentSkills(client, userId, agentId)).find((s) => s.key === key);
  if (skill === undefined) return undefined;
  await client.query(enabled ? OPT_IN_SQL : OPT_OUT_SQL, [userId, agentId, key]);
  return { ...skill, enabled };
}
