import { BUILTIN_SKILLS, builtinSkill } from '@magnet/api-contract/skills';
import type { AgentSkill, BuiltinSkill, Skill } from '@magnet/api-contract/skills';
import type pg from 'pg';
import { skillSettingRows, type SkillSettingRow } from './skill-settings.js';

export interface SkillRow {
  key: string;
  builtin: boolean;
  name: string;
  description: string;
  instructions: string;
}

export interface AgentSkillSummary {
  key: string;
  name: string;
  description: string;
}

const ROWS_SQL = `SELECT key, builtin, name, description, instructions FROM runtime.user_skills
  WHERE user_id = $1 AND ($2::public.ulid IS NULL OR scope_agent_id IS NULL OR scope_agent_id = $2)
  ORDER BY updated_at, key`;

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

export function missingRequirements(
  requires: readonly string[],
  granted: ReadonlySet<string>,
): string[] {
  return requires.filter((r) => !granted.has(r));
}

interface Settings {
  defaults: Map<string, boolean>;
  own: Map<string, SkillSettingRow>;
}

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

export async function userSkills(
  client: pg.PoolClient,
  userId: string,
  agentId?: string,
): Promise<Skill[]> {
  const res = await client.query<SkillRow>(ROWS_SQL, [userId, agentId ?? null]);
  const { defaults } = await settingsOf(client, userId);
  return mergeSkills(res.rows, defaults);
}

interface ResolvedSkill {
  agent: AgentSkill;
  instructions: string;
}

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

const usable = (s: ResolvedSkill): boolean => s.agent.enabled && s.agent.missing === undefined;

export async function agentSkills(
  client: pg.PoolClient,
  userId: string,
  agentId: string,
  granted?: ReadonlySet<string>,
): Promise<AgentSkill[]> {
  return (await resolveForAgent(client, userId, agentId, granted)).map((s) => s.agent);
}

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
