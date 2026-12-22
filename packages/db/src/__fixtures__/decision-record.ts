import type pg from 'pg';
import { A, B, asTenant, fixture, randomUlid } from './db.js';

export const MIGRATION = '0353_decision_record.sql';
export const PURGE_MIGRATION = '0354_decision_tool.sql';
export const WORKER = 'agent_worker_decision';
export const OWNER = 'runtime_owner';
export const CAP = 50;

export const USER_SQL = 'INSERT INTO registry."user" (id, username) VALUES ($1, $2)';
export const AGENT_SQL = 'INSERT INTO registry.agent (id, owner_id, status) VALUES ($1, $2, $3)';
export const STATE_SQL = `INSERT INTO runtime.thread_state (thread_id, user_id, agent_id, title)
  VALUES ($1, $2, $3, 't')`;
export const ROOM_SQL = `INSERT INTO runtime.room (id, user_id, title, lead_agent_id, archived_at)
  VALUES ($1, $2, 'r', $3, NULL)`;
export const ARCHIVE_AGENT_SQL = `UPDATE registry.agent SET status = 'archived', archived_at = now()
  WHERE id = $1`;
export const ARCHIVE_ROOM_SQL = 'UPDATE runtime.room SET archived_at = now() WHERE id = $1';
export const INSERT_SQL = `INSERT INTO runtime.decision_record (id, user_id, thread_id, agent_id, text, taint)
  VALUES ($1, $2, $3, $4, $5, $6)`;
export const OWNER_INSERT_SQL = `INSERT INTO runtime.decision_record
  (id, user_id, thread_id, agent_id, text, taint, source)
  VALUES ($1, $2, $3, $4, $5, $6, $7)`;
export const COUNT_SQL = `SELECT count(*)::int AS n FROM runtime.decision_record
  WHERE thread_id = ANY($1::text[])`;
export const PURGE_AGENT_SQL = 'SELECT registry.purge_agent($1, $2) AS outcome';
export const PURGE_ROOM_SQL = 'SELECT runtime.purge_room($1, $2) AS outcome';
export const DELETE_USER_SQL = 'DELETE FROM registry."user" WHERE id = $1';

export const agentA = fixture('DA');
export const agentA2 = fixture('DB');
export const agentB = fixture('DC');
export const threadA = fixture('DD');
export const threadA2 = fixture('DE');
export const threadB = fixture('DF');
export const room = fixture('DG');
export const roomKept = fixture('DH');
export const evt = (n: number): string => fixture(`DV${String(n)}`);

export const recordId = randomUlid;

export async function asRole(c: pg.Client, role: string, user: string): Promise<void> {
  await c.query('RESET ROLE');
  await asTenant(c, user);
  await c.query(`SET LOCAL ROLE ${role}`);
}

export async function archive(c: pg.Client, user: string, sql: string, id: string): Promise<void> {
  await c.query('RESET ROLE');
  await asTenant(c, user);
  await c.query(sql, [id]);
}

export async function seed(c: pg.Client): Promise<void> {
  await c.query('GRANT USAGE ON SCHEMA registry TO runtime_owner');
  await c.query('GRANT SELECT (id, owner_id) ON registry.agent TO runtime_owner');
  for (const [user, agents] of [
    [
      A,
      [
        [agentA, 'active'],
        [agentA2, 'active'],
      ],
    ],
    [B, [[agentB, 'active']]],
  ] as const) {
    await asTenant(c, user);
    await c.query(USER_SQL, [user, `dr-${user}`]);
    for (const [agent, status] of agents) await c.query(AGENT_SQL, [agent, user, status]);
  }
}

export async function put(
  c: pg.Client,
  user: string,
  thread: string,
  agent: string | null,
  text = 'we use Postgres',
  taint: string[] = [],
): Promise<void> {
  if (agent === null) {
    await c.query('RESET ROLE');
    await asTenant(c, user);
    await c.query(OWNER_INSERT_SQL, [recordId(), user, thread, null, text, taint, 'user']);
  } else {
    await asRole(c, WORKER, user);
    await c.query(INSERT_SQL, [recordId(), user, thread, agent, text, taint]);
  }
  await c.query('RESET ROLE');
}

export async function count(c: pg.Client, user: string, threads: string[]): Promise<number> {
  await c.query('RESET ROLE');
  await asTenant(c, user);
  return (await c.query<{ n: number }>(COUNT_SQL, [threads])).rows[0]?.n ?? -1;
}

export const PRIVILEGE_SQL = `SELECT a.attname || ':' || p.priv AS col
  FROM pg_attribute a CROSS JOIN unnest(ARRAY['SELECT', 'INSERT', 'UPDATE']) AS p (priv)
  WHERE a.attrelid = 'runtime.decision_record'::regclass AND a.attnum > 0 AND NOT a.attisdropped
    AND has_column_privilege($1, a.attrelid, a.attnum, p.priv)
  ORDER BY 1`;

export const SNAPSHOT_SQL = `SELECT 'policy ' || polname || ' ' || polcmd::text || ' ' || polpermissive::text || ' '
      || coalesce(pg_get_expr(polqual, polrelid), '') || ' '
      || coalesce(pg_get_expr(polwithcheck, polrelid), '') AS line
    FROM pg_policy WHERE polrelid = 'runtime.decision_record'::regclass
  UNION ALL SELECT 'constraint ' || conname || ' ' || pg_get_constraintdef(oid)
    FROM pg_constraint WHERE conrelid = 'runtime.decision_record'::regclass
  UNION ALL SELECT 'trigger ' || pg_get_triggerdef(oid)
    FROM pg_trigger WHERE tgrelid = 'runtime.decision_record'::regclass AND NOT tgisinternal
  UNION ALL SELECT 'index ' || indexdef FROM pg_indexes
    WHERE schemaname = 'runtime' AND tablename = 'decision_record'
  UNION ALL SELECT 'table ' || relrowsecurity::text || relforcerowsecurity::text || ' ' || relowner::regrole
      || ' ' || coalesce(relacl::text, '')
    FROM pg_class WHERE oid = 'runtime.decision_record'::regclass
  UNION ALL SELECT 'column ' || attname || ' ' || coalesce(attacl::text, '')
    FROM pg_attribute WHERE attrelid = 'runtime.decision_record'::regclass AND attnum > 0
  UNION ALL SELECT 'function ' || p.oid::regprocedure || ' ' || p.proowner::regrole || ' '
      || coalesce(p.proacl::text, '') || ' ' || md5(p.prosrc)
    FROM pg_proc p WHERE p.proname IN ('decision_taint_ok', 'decision_record_cap', 'purge_agent',
      'purge_room', 'purge_user_dev_settings')
  UNION ALL SELECT 'member ' || m.roleid::regrole || ' ' || m.member::regrole
    FROM pg_auth_members m WHERE m.roleid = 'agent_worker_decision'::regrole
  ORDER BY 1`;

export async function snapshot(c: pg.Client): Promise<string[]> {
  return (await c.query<{ line: string }>(SNAPSHOT_SQL)).rows.map((r) => r.line);
}
