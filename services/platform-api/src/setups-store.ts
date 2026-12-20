import type { AgentToolGrant } from '@magnet/api-contract';
import { BUILTIN_SETUPS, CustomSetupKey, MAX_SAVED_SETUPS } from '@magnet/api-contract/setups';
import type { BuiltinSetup } from '@magnet/api-contract/setups';
import type pg from 'pg';
import { ulid } from 'ulid';

export interface SavedSetup {
  key: string;
  title: string;
  description: string;
  tools: AgentToolGrant[];
  skills: string[];
  subAgents: boolean;
}

export interface ResolvedSetup {
  key: string;
  builtin: boolean;
  title: string;
  description: string;
  tools: 'user-defaults' | readonly AgentToolGrant[];
  skills: readonly string[];
  subAgents: boolean;
}

interface SetupRow {
  key: string;
  title: string;
  description: string;
  tools: AgentToolGrant[];
  skills: string[];
  sub_agents: boolean;
}

const CUSTOM_SETUP_PREFIX = 'custom-';
const COLUMNS = 'key, title, description, tools, skills, sub_agents';
const OWN = "user_id = current_setting('app.user_id', true)";
const ROWS_SQL = `SELECT ${COLUMNS} FROM runtime.user_setup WHERE ${OWN} ORDER BY created_at, key`;
const ROW_SQL = `SELECT ${COLUMNS} FROM runtime.user_setup WHERE ${OWN} AND key = $1`;
const COUNT_SQL = `SELECT count(*)::int AS n FROM runtime.user_setup WHERE ${OWN}`;
const INSERT_SQL = `INSERT INTO runtime.user_setup
  (user_id, key, title, description, tools, skills, sub_agents)
  VALUES (current_setting('app.user_id', true), $1, $2, $3, $4::jsonb, $5::text[], $6)`;
const DELETE_SQL = `DELETE FROM runtime.user_setup WHERE ${OWN} AND key = $1`;
const LOCK_SQL = 'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))';

const toSaved = (r: SetupRow): SavedSetup => ({
  key: r.key,
  title: r.title,
  description: r.description,
  tools: r.tools,
  skills: r.skills,
  subAgents: r.sub_agents,
});

export async function readSetups(client: pg.PoolClient): Promise<SavedSetup[]> {
  return (await client.query<SetupRow>(ROWS_SQL)).rows.map(toSaved);
}

export async function readSetup(
  client: pg.PoolClient,
  key: string,
): Promise<SavedSetup | undefined> {
  if (!CustomSetupKey.safeParse(key).success) return undefined;
  const row = (await client.query<SetupRow>(ROW_SQL, [key])).rows[0];
  return row === undefined ? undefined : toSaved(row);
}

export async function createSetup(
  client: pg.PoolClient,
  userId: string,
  setup: Omit<SavedSetup, 'key'>,
): Promise<SavedSetup | null> {
  await client.query(LOCK_SQL, [`user_setup:${userId}`]);
  const counted = await client.query<{ n: number }>(COUNT_SQL);
  if ((counted.rows[0]?.n ?? 0) >= MAX_SAVED_SETUPS) return null;
  const key = `${CUSTOM_SETUP_PREFIX}${ulid().toLowerCase()}`;
  const tools = JSON.stringify(setup.tools);
  const params = [key, setup.title, setup.description, tools, setup.skills, setup.subAgents];
  await client.query(INSERT_SQL, params);
  return { key, ...setup };
}

export async function deleteSetup(client: pg.PoolClient, key: string): Promise<boolean> {
  if (!CustomSetupKey.safeParse(key).success) return false;
  return ((await client.query(DELETE_SQL, [key])).rowCount ?? 0) > 0;
}

export async function resolveSetup(
  client: pg.PoolClient,
  key: string,
  builtins: readonly BuiltinSetup[] = BUILTIN_SETUPS,
): Promise<ResolvedSetup | undefined> {
  const def = builtins.find((s) => s.key === key);
  if (def !== undefined) {
    const { title, description, tools, skills } = def;
    return {
      key,
      builtin: true,
      title,
      description,
      tools,
      skills,
      subAgents: def.settings.subAgents,
    };
  }
  const saved = await readSetup(client, key);
  return saved === undefined ? undefined : { ...saved, builtin: false };
}
