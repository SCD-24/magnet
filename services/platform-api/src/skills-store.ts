import {
  MAX_CUSTOM_SKILLS,
  SKILL_KEY_PATTERN,
  builtinSkill,
  isReservedSkillKey,
  skillKeyFromName,
} from '@magnet/api-contract/skills';
import type { AgentSkill, BuiltinSkill, Skill, SkillBody } from '@magnet/api-contract/skills';
import {
  agentSkills,
  appendVersion,
  clearAgentSkillSetting,
  deleteSkillSettings,
  setAgentSkillSetting,
  userSkills,
} from '@magnet/db';
import type { SkillVersionOrigin } from '@magnet/db';
import type pg from 'pg';

/**
 * Why a custom skill could not be added; 'reserved' when its key is one of RESERVED_SKILL_KEYS.
 */
export type CreateRefusal = 'invalid_name' | 'name_taken' | 'limit' | 'reserved';

/** The accepted agent proposal a write applies. */
export interface ProposalSource {
  /** Proposal ULID, recorded on the version. */
  id: string;
  /** The key the agent proposed (a new skill keeps it rather than deriving one from its name). */
  key: string;
  /** The proposing agent; a new skill is scoped to it until widened. */
  agentId: string;
}

const UPSERT_OVERRIDE_SQL = `INSERT INTO runtime.user_skills
  (user_id, key, builtin, name, description, instructions) VALUES ($1, $2, true, $3, $4, $5)
  ON CONFLICT (user_id, key) DO UPDATE SET name = excluded.name,
  description = excluded.description, instructions = excluded.instructions, updated_at = now()`;
const INSERT_CUSTOM_SQL = `INSERT INTO runtime.user_skills
  (user_id, key, builtin, name, description, instructions, scope_agent_id)
  VALUES ($1, $2, false, $3, $4, $5, $6)
  ON CONFLICT (user_id, key) DO NOTHING`;
const UPDATE_CUSTOM_SQL = `UPDATE runtime.user_skills
  SET name = $3, description = $4, instructions = $5, updated_at = now()
  WHERE user_id = $1 AND key = $2 AND NOT builtin`;
const COUNT_CUSTOM_SQL = `SELECT count(*)::int AS n FROM runtime.user_skills
  WHERE user_id = $1 AND NOT builtin`;
const DELETE_SQL = 'DELETE FROM runtime.user_skills WHERE user_id = $1 AND key = $2';
const RESET_SQL = `DELETE FROM runtime.user_skills
  WHERE user_id = $1 AND builtin AND NOT (key = ANY($2::text[])) RETURNING key`;
const WIDEN_SQL = `UPDATE runtime.user_skills SET scope_agent_id = NULL
  WHERE user_id = $1 AND key = $2`;
const LOCK_SQL = 'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))';

const texts = (b: SkillBody) => [b.name, b.description, b.instructions];

/** Take the per-user skills lock; it holds until the transaction ends. */
export const lockSkills = (client: pg.PoolClient, userId: string) =>
  client.query(LOCK_SQL, [`skills:${userId}`]);

/** Append the version a write just made, in the writer's transaction (lock already held). */
async function recordVersion(
  client: pg.PoolClient,
  key: string,
  body: SkillBody,
  origin: SkillVersionOrigin,
  proposalId?: string,
): Promise<void> {
  await appendVersion(client, { key, origin, ...body, proposalId });
}

/** The version origin of a write: an accepted proposal's, else `origin`. */
const originOf = (origin: SkillVersionOrigin, proposalId: string | undefined) =>
  proposalId === undefined ? origin : 'agent_proposal';

/**
 * Store the user's override of a built-in skill.
 * @param client - a client running under the user's RLS context.
 * @param userId - tenant ULID.
 * @param def - the built-in skill.
 * @param body - the override texts.
 * @param origin - how the version came to be (a user edit, or a rollback).
 * @param proposalId - the accepted agent proposal this applies; the version's origin is then
 *   `agent_proposal`.
 */
export async function saveOverride(
  client: pg.PoolClient,
  userId: string,
  def: BuiltinSkill,
  body: SkillBody,
  origin: SkillVersionOrigin = 'user',
  proposalId?: string,
): Promise<Skill> {
  await lockSkills(client, userId);
  await client.query(UPSERT_OVERRIDE_SQL, [userId, def.key, ...texts(body)]);
  await recordVersion(client, def.key, body, originOf(origin, proposalId), proposalId);
  return { key: def.key, builtin: true, customized: true, ...body };
}

/**
 * Add a custom skill keyed by its name, under a per-user transaction lock so concurrent adds
 * cannot pass the limit together.
 * @param client - a client running under the user's RLS context, inside its transaction.
 * @param userId - tenant ULID.
 * @param body - the skill texts.
 * @param proposal - the accepted agent proposal this applies: the skill takes the proposed key
 *   (same key rules), is scoped to the proposing agent, and its version has origin
 *   `agent_proposal`.
 * @returns the new skill, or why it was refused.
 */
export async function createCustom(
  client: pg.PoolClient,
  userId: string,
  body: SkillBody,
  proposal?: ProposalSource,
): Promise<Skill | CreateRefusal> {
  const key = proposal === undefined ? skillKeyFromName(body.name) : proposal.key;
  if (key === undefined || !SKILL_KEY_PATTERN.test(key)) return 'invalid_name';
  if (isReservedSkillKey(key)) return 'reserved';
  await lockSkills(client, userId);
  const counted = await client.query<{ n: number }>(COUNT_CUSTOM_SQL, [userId]);
  if ((counted.rows[0]?.n ?? 0) >= MAX_CUSTOM_SKILLS) return 'limit';
  const scope = proposal?.agentId ?? null;
  const res = await client.query(INSERT_CUSTOM_SQL, [userId, key, ...texts(body), scope]);
  if ((res.rowCount ?? 0) === 0) return 'name_taken';
  await recordVersion(client, key, body, originOf('user', proposal?.id), proposal?.id);
  return { key, builtin: false, customized: false, ...body };
}

/**
 * Replace a custom skill's texts; its key stays.
 * @param client - a client running under the user's RLS context.
 * @param userId - tenant ULID.
 * @param key - custom key.
 * @param body - the new texts.
 * @param origin - how the version came to be (a user edit, or a rollback).
 * @param proposalId - the accepted agent proposal this applies; the version's origin is then
 *   `agent_proposal`.
 * @returns the skill, or undefined when the user has no custom skill with that key.
 */
export async function updateCustom(
  client: pg.PoolClient,
  userId: string,
  key: string,
  body: SkillBody,
  origin: SkillVersionOrigin = 'user',
  proposalId?: string,
): Promise<Skill | undefined> {
  await lockSkills(client, userId);
  const res = await client.query(UPDATE_CUSTOM_SQL, [userId, key, ...texts(body)]);
  if ((res.rowCount ?? 0) === 0) return undefined;
  await recordVersion(client, key, body, originOf(origin, proposalId), proposalId);
  return { key, builtin: false, customized: false, ...body };
}

/**
 * Delete one row: a built-in key's override (reset to default) or a custom skill together with
 * its runtime.skill_setting rows (every agent's and the user's default). Resetting a built-in appends a 'reset' version holding the default
 * texts; deleting a custom skill appends nothing, so its history stays readable.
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
  await lockSkills(client, userId);
  const deleted = ((await client.query(DELETE_SQL, [userId, key])).rowCount ?? 0) > 0;
  const def = builtinSkill(key);
  if (!deleted) return false;
  if (def === undefined) await deleteSkillSettings(client, userId, key);
  else await recordVersion(client, key, def, 'reset');
  return true;
}

/**
 * Delete every override of a built-in skill except those of the kept keys (each deleted one
 * appends a 'reset' version); custom skills and skill settings stay.
 * @param client - a client running under the user's RLS context.
 * @param userId - tenant ULID.
 * @param keep - built-in keys whose override stays, with no version appended.
 */
export async function resetBuiltins(
  client: pg.PoolClient,
  userId: string,
  keep: readonly string[] = [],
): Promise<void> {
  await lockSkills(client, userId);
  const gone = await client.query<{ key: string }>(RESET_SQL, [userId, keep]);
  for (const { key } of gone.rows) {
    const def = builtinSkill(key);
    if (def !== undefined) await recordVersion(client, key, def, 'reset');
  }
}

/**
 * Make a skill reach every agent of the user (scope_agent_id NULL); its texts and versions stay.
 * @param client - a client running under the user's RLS context.
 * @param userId - tenant ULID.
 * @param key - the skill key.
 * @returns whether the user has a stored skill with that key.
 */
export async function widenSkill(
  client: pg.PoolClient,
  userId: string,
  key: string,
): Promise<boolean> {
  await lockSkills(client, userId);
  return ((await client.query(WIDEN_SQL, [userId, key])).rowCount ?? 0) > 0;
}

/**
 * Switch one skill on or off for one agent, under the per-user skills lock. A value equal to the
 * user's current default for the skill (the user's default, else the skill's own) removes the
 * agent's runtime.skill_setting row, whoever wrote it, so the agent follows later changes of the
 * default; any other value is stored as the user's row (source 'user'), replacing a setup's.
 * @param client - a client running under the user's RLS context.
 * @param userId - tenant ULID.
 * @param agentId - the agent's ULID (its ownership already checked).
 * @param key - the skill key.
 * @param enabled - the new value.
 * @returns the agent's skill (source 'default' when the row was removed, else 'user'), or
 *   undefined when the user has no skill with that key.
 */
export async function setAgentSkill(
  client: pg.PoolClient,
  userId: string,
  agentId: string,
  key: string,
  enabled: boolean,
): Promise<AgentSkill | undefined> {
  await lockSkills(client, userId);
  const skill = (await agentSkills(client, userId, agentId)).find((s) => s.key === key);
  if (skill === undefined) return undefined;
  const def = (await userSkills(client, userId)).find((s) => s.key === key)?.defaultEnabled;
  if (enabled === (def ?? true)) {
    await clearAgentSkillSetting(client, userId, agentId, key);
    return { ...skill, enabled, source: 'default' };
  }
  await setAgentSkillSetting(client, userId, agentId, key, enabled);
  return { ...skill, enabled, source: 'user' };
}
