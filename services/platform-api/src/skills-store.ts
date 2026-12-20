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

export type CreateRefusal = 'invalid_name' | 'name_taken' | 'limit' | 'reserved';

export interface ProposalSource {
  id: string;
  key: string;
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

export const lockSkills = (client: pg.PoolClient, userId: string) =>
  client.query(LOCK_SQL, [`skills:${userId}`]);

async function recordVersion(
  client: pg.PoolClient,
  key: string,
  body: SkillBody,
  origin: SkillVersionOrigin,
  proposalId?: string,
): Promise<void> {
  await appendVersion(client, { key, origin, ...body, proposalId });
}

const originOf = (origin: SkillVersionOrigin, proposalId: string | undefined) =>
  proposalId === undefined ? origin : 'agent_proposal';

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

export async function widenSkill(
  client: pg.PoolClient,
  userId: string,
  key: string,
): Promise<boolean> {
  await lockSkills(client, userId);
  return ((await client.query(WIDEN_SQL, [userId, key])).rowCount ?? 0) > 0;
}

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
