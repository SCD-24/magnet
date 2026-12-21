import type pg from 'pg';

export interface SecretActivityRow {
  id: string;
  kind: 'used' | 'changed';
  occurredAt: Date;
  host: string;
  routineId: string | null;
  commandHash: string | null;
  turnedOn: boolean | null;
  changedBy: string | null;
}

export interface SecretActivityQuery {
  secretId: string;
  name: string;
  host: string;
  since: Date;
  before: string | null;
  limit: number;
}

interface Raw {
  id: string;
  kind: 'used' | 'changed';
  occurred_at: Date;
  host: string;
  routine_id: string | null;
  command_hash: string | null;
  turned_on: boolean | null;
  changed_by: string | null;
}

const ACTIVITY_SQL = `SELECT id, kind, occurred_at, host, routine_id, command_hash, turned_on, changed_by
  FROM event_log.secret_unattended_activity($1, $2, $3, $4, $5, $6)`;
const ROUTINE_NAMES_SQL = 'SELECT id, name FROM scheduling.routine_names($1::text[])';

export async function secretUnattendedActivity(
  client: pg.PoolClient | pg.Client,
  q: SecretActivityQuery,
): Promise<SecretActivityRow[]> {
  const res = await client.query<Raw>(ACTIVITY_SQL, [
    q.secretId,
    q.name,
    q.host,
    q.since,
    q.before,
    q.limit,
  ]);
  return res.rows.map((r) => ({
    id: r.id,
    kind: r.kind,
    occurredAt: r.occurred_at,
    host: r.host,
    routineId: r.routine_id,
    commandHash: r.command_hash,
    turnedOn: r.turned_on,
    changedBy: r.changed_by,
  }));
}

export async function routineNamesOf(
  client: pg.PoolClient | pg.Client,
  ids: string[],
): Promise<Map<string, string>> {
  if (ids.length === 0) return new Map();
  const res = await client.query<{ id: string; name: string }>(ROUTINE_NAMES_SQL, [ids]);
  return new Map(res.rows.map((r) => [r.id, r.name]));
}
