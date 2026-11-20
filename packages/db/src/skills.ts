import { BUILTIN_SKILLS, builtinSkill } from '@magnet/api-contract/skills';
import type { AgentSkill, BuiltinSkill, Skill } from '@magnet/api-contract/skills';
import type pg from 'pg';
import { skillSettingRows, type SkillSettingRow } from './skill-settings.js';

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

/** A built-in skill with the user's override texts applied (when there is one). */
function builtinItem(def: BuiltinSkill, row: SkillRow | undefined, enabled?: boolean): Skill {
  return {
    key: def.key,
    builtin: true,
    customized: row !== undefined,
    name: row?.name ?? def.name,
    description: row?.description ?? def.description,
    instructions: row?.instructions ?? def.instructions,
    defaultEnabled: enabled ?? !def.optIn,
  };
}

/** A custom skill; on by default unless the user's default says otherwise. */
function customItem(row: SkillRow, enabled?: boolean): Skill {
  const { key, name, description, instructions } = row;
  const defaultEnabled = enabled ?? true;
  return {
    key,
    builtin: false,
    customized: false,
    name,
    description,
    instructions,
    defaultEnabled,
  };
}

/**
 * The effective skill list: built-ins in list order (override texts where the user has one),
 * then the custom skills in the order of `rows`. `defaultEnabled` is the user's default where
 * there is one, else the built-in default (on unless opt-in), else on for a custom skill.
 * @param rows - the user's stored rows.
 * @param defaults - the user's default per skill key (runtime.skill_setting rows with no agent).
 */
export function mergeSkills(
  rows: readonly SkillRow[],
  defaults: ReadonlyMap<string, boolean> = new Map(),
): Skill[] {
  const overrides = new Map(rows.filter((r) => r.builtin).map((r) => [r.key, r]));
  const builtins = BUILTIN_SKILLS.map((d) =>
    builtinItem(d, overrides.get(d.key), defaults.get(d.key)),
  );
  const custom = rows.filter((r) => !r.builtin).map((r) => customItem(r, defaults.get(r.key)));
  return [...builtins, ...custom];
}

/**
 * The requirements not in a granted set.
 * @param requires - requirement keys (`<tool_id>:<action>`).
 * @param granted - the requirement keys the agent holds.
 * @returns the missing keys, in the order of `requires`.
 */
export function missingRequirements(
  requires: readonly string[],
  granted: ReadonlySet<string>,
): string[] {
  return requires.filter((r) => !granted.has(r));
}

/** The user's default rows by key, and one agent's own rows by key. */
interface Settings {
  defaults: Map<string, boolean>;
  own: Map<string, SkillSettingRow>;
}

/** Reads the skill settings of the user and (when given) one agent. */
async function settingsOf(
  client: pg.PoolClient,
  userId: string,
  agentId?: string,
): Promise<Settings> {
  const settings: Settings = { defaults: new Map(), own: new Map() };
  for (const row of await skillSettingRows(client, userId, agentId)) {
    if (row.agentId === null) settings.defaults.set(row.key, row.enabled);
    else settings.own.set(row.key, row);
  }
  return settings;
}

/**
 * Every skill of a user with its effective texts and default: built-ins first, then custom skills
 * (oldest update first). The client must run under the user's RLS context (`withUserContext`)
 * with a role that may read runtime.user_skills and runtime.skill_setting.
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
  const { defaults } = await settingsOf(client, userId);
  return mergeSkills(res.rows, defaults);
}

/** One skill of an agent with its full instructions. */
interface ResolvedSkill {
  agent: AgentSkill;
  instructions: string;
}

/** The agent's view of one skill: its own row, else the user's default, else the skill default. */
function resolveSkill(
  skill: Skill,
  own: SkillSettingRow | undefined,
  granted: ReadonlySet<string> | undefined,
): ResolvedSkill {
  const { key, name, description, instructions } = skill;
  const enabled = own?.enabled ?? skill.defaultEnabled ?? true;
  const agent: AgentSkill = { key, name, description, enabled, source: own?.source ?? 'default' };
  const missing =
    granted === undefined ? [] : missingRequirements(builtinSkill(key)?.requires ?? [], granted);
  if (missing.length > 0) agent.missing = missing;
  return { agent, instructions };
}

/** Every skill visible to one agent, resolved for it. */
async function resolveForAgent(
  client: pg.PoolClient,
  userId: string,
  agentId: string,
  granted: ReadonlySet<string> | undefined,
): Promise<ResolvedSkill[]> {
  const res = await client.query<SkillRow>(ROWS_SQL, [userId, agentId]);
  const { defaults, own } = await settingsOf(client, userId, agentId);
  return mergeSkills(res.rows, defaults).map((s) => resolveSkill(s, own.get(s.key), granted));
}

/** Whether an agent may use a resolved skill: enabled and with every requirement granted. */
const usable = (s: ResolvedSkill): boolean => s.agent.enabled && s.agent.missing === undefined;

/**
 * Every skill of a user visible to one agent, with whether it is enabled for it and who decided
 * that (`source`).
 * @param client - client scoped to the user (see {@link userSkills}).
 * @param userId - tenant ULID.
 * @param agentId - the agent's ULID.
 * @param granted - the requirement keys the agent's grants hold; when given, `missing` lists the
 *   requirements of a skill not in it. Omitted: requirements are not checked.
 */
export async function agentSkills(
  client: pg.PoolClient,
  userId: string,
  agentId: string,
  granted?: ReadonlySet<string>,
): Promise<AgentSkill[]> {
  return (await resolveForAgent(client, userId, agentId, granted)).map((s) => s.agent);
}

/**
 * The skills an agent may use: built-ins (with the user's overrides) and the user's custom
 * skills that are enabled for it with no requirement missing, minus the ones scoped to another
 * agent.
 * @param client - client scoped to the user (see {@link userSkills}).
 * @param userId - tenant ULID.
 * @param agentId - the agent's ULID.
 * @param granted - the requirement keys the agent's grants hold; a skill with a requirement not in
 *   it is left out, so an empty set hides every skill with requirements.
 */
export async function skillsForAgent(
  client: pg.PoolClient,
  userId: string,
  agentId: string,
  granted: ReadonlySet<string>,
): Promise<AgentSkillSummary[]> {
  const skills = await resolveForAgent(client, userId, agentId, granted);
  return skills.filter(usable).map(({ agent: { key, name, description } }) => {
    return { key, name, description };
  });
}

const SCOPED_KEYS_SQL = `SELECT key FROM runtime.user_skills
  WHERE user_id = $1 AND NOT builtin AND scope_agent_id = $2::public.ulid`;

/**
 * The keys of the custom skills an agent always lists: the ones an agent setup switched on for it
 * (a setting row with source 'setup') and the ones scoped to it. A skill the user switched on by
 * hand, one scoped to another agent and another user's skill are not among them.
 * @param client - client scoped to the user (see {@link userSkills}).
 * @param userId - tenant ULID.
 * @param agentId - the agent's ULID.
 */
export async function alwaysOnSkillKeys(
  client: pg.PoolClient,
  userId: string,
  agentId: string,
): Promise<Set<string>> {
  const rows = await skillSettingRows(client, userId, agentId);
  const setup = rows.filter((r) => r.agentId === agentId && r.source === 'setup');
  const scoped = await client.query<{ key: string }>(SCOPED_KEYS_SQL, [userId, agentId]);
  return new Set([...setup.map((r) => r.key), ...scoped.rows.map((r) => r.key)]);
}

/**
 * The full instructions of one skill for an agent.
 * @param client - client scoped to the user (see {@link userSkills}).
 * @param userId - tenant ULID.
 * @param agentId - the agent's ULID.
 * @param key - the skill key.
 * @param granted - the requirement keys the agent's grants hold; a skill with a requirement not in
 *   it gives null, so an empty set hides every skill with requirements.
 * @returns the instructions, or null when the key is unknown, scoped to another agent, not
 *   enabled for this agent, or missing a requirement.
 */
export async function skillInstructions(
  client: pg.PoolClient,
  userId: string,
  agentId: string,
  key: string,
  granted: ReadonlySet<string>,
): Promise<string | null> {
  const skills = await resolveForAgent(client, userId, agentId, granted);
  const found = skills.find((s) => s.agent.key === key);
  return found !== undefined && usable(found) ? found.instructions : null;
}
