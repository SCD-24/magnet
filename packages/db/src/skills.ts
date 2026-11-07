import { BUILTIN_SKILLS } from '@magnet/api-contract/skills';
import type { AgentSkill, BuiltinSkill, Skill } from '@magnet/api-contract/skills';
import type pg from 'pg';

/** One stored row of runtime.user_skills. */
export interface SkillRow {
  key: string;
  builtin: boolean;
  name: string;
  description: string;
  instructions: string;
}

/** A skill as an agent sees it in its list: what it is and when to use it. */
export interface AgentSkillSummary {
  key: string;
  name: string;
  description: string;
}

const ROWS_SQL = `SELECT key, builtin, name, description, instructions FROM runtime.user_skills
  WHERE user_id = $1 AND ($2::public.ulid IS NULL OR scope_agent_id IS NULL OR scope_agent_id = $2)
  ORDER BY updated_at, key`;
const OPTOUTS_SQL = `SELECT skill_key FROM runtime.agent_skill_optouts
  WHERE user_id = $1 AND agent_id = $2`;

/** A built-in skill with the user's override texts applied (when there is one). */
function builtinItem(def: BuiltinSkill, row: SkillRow | undefined): Skill {
  return {
    key: def.key,
    builtin: true,
    customized: row !== undefined,
    name: row?.name ?? def.name,
    description: row?.description ?? def.description,
    instructions: row?.instructions ?? def.instructions,
  };
}

/** A custom skill. */
function customItem(row: SkillRow): Skill {
  const { key, name, description, instructions } = row;
  return { key, builtin: false, customized: false, name, description, instructions };
}

/**
 * The effective skill list: built-ins in list order (override texts where the user has one),
 * then the custom skills in the order of `rows`.
 * @param rows - the user's stored rows.
 */
export function mergeSkills(rows: readonly SkillRow[]): Skill[] {
  const overrides = new Map(rows.filter((r) => r.builtin).map((r) => [r.key, r]));
  const builtins = BUILTIN_SKILLS.map((d) => builtinItem(d, overrides.get(d.key)));
  return [...builtins, ...rows.filter((r) => !r.builtin).map(customItem)];
}

/**
 * Every skill of a user with its effective texts: built-ins first, then custom skills (oldest
 * update first). The client must run under the user's RLS context (`withUserContext`) with a role
 * that may read runtime.user_skills.
 * @param client - client scoped to the user.
 * @param userId - tenant ULID.
 * @param agentId - when given, skills scoped to a different agent are left out; skills with no
 *   scope stay. Omitted: every skill of the user.
 */
export async function userSkills(
  client: pg.PoolClient,
  userId: string,
  agentId?: string,
): Promise<Skill[]> {
  const res = await client.query<SkillRow>(ROWS_SQL, [userId, agentId ?? null]);
  return mergeSkills(res.rows);
}

/** The keys of the skills the user switched off for one agent. */
async function optedOut(client: pg.PoolClient, userId: string, agentId: string) {
  const res = await client.query<{ skill_key: string }>(OPTOUTS_SQL, [userId, agentId]);
  return new Set(res.rows.map((r) => r.skill_key));
}

/**
 * Every skill of a user visible to one agent, with whether it is enabled for it (not opted out).
 * @param client - client scoped to the user (see {@link userSkills}).
 * @param userId - tenant ULID.
 * @param agentId - the agent's ULID.
 */
export async function agentSkills(
  client: pg.PoolClient,
  userId: string,
  agentId: string,
): Promise<AgentSkill[]> {
  const skills = await userSkills(client, userId, agentId);
  const off = await optedOut(client, userId, agentId);
  return skills.map(({ key, name, description }) => {
    return { key, name, description, enabled: !off.has(key) };
  });
}

/**
 * The skills an agent may use: built-ins (with the user's overrides) and the user's custom
 * skills, minus the ones the user switched off or scoped to another agent.
 * @param client - client scoped to the user (see {@link userSkills}).
 * @param userId - tenant ULID.
 * @param agentId - the agent's ULID.
 */
export async function skillsForAgent(
  client: pg.PoolClient,
  userId: string,
  agentId: string,
): Promise<AgentSkillSummary[]> {
  const skills = await agentSkills(client, userId, agentId);
  return skills
    .filter((s) => s.enabled)
    .map(({ key, name, description }) => {
      return { key, name, description };
    });
}

/**
 * The full instructions of one skill for an agent.
 * @param client - client scoped to the user (see {@link userSkills}).
 * @param userId - tenant ULID.
 * @param agentId - the agent's ULID.
 * @param key - the skill key.
 * @returns the instructions, or null when the key is unknown, switched off for this agent, or
 *   scoped to another agent.
 */
export async function skillInstructions(
  client: pg.PoolClient,
  userId: string,
  agentId: string,
  key: string,
): Promise<string | null> {
  if ((await optedOut(client, userId, agentId)).has(key)) return null;
  const skills = await userSkills(client, userId, agentId);
  return skills.find((s) => s.key === key)?.instructions ?? null;
}
