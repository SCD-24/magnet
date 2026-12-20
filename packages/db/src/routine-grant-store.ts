import {
  ROUTINE_GRANT_MAX_TTL_S,
  routineGrantSchema,
  routineSpecHash,
  type RoutineGrant,
  type RoutineGrantCommand,
  type RoutineGrantLimits,
} from '@magnet/runtime-contracts';
import type pg from 'pg';
import { ulid } from 'ulid';

const SELECT_ROUTINE_SQL = `SELECT agent_id, kind, event_filter, prompt FROM scheduling.routine
  WHERE id = $1 AND user_id = $2`;
const LOCK_ROUTINE_SQL = SELECT_ROUTINE_SQL + ' FOR UPDATE';
const NOW_SQL = 'SELECT extract(epoch FROM clock_timestamp())::bigint AS now';
const REVOKE_SQL = `UPDATE scheduling.routine_grant SET revoked_at = $3
  WHERE routine_id = $1 AND user_id = $2 AND revoked_at IS NULL`;
const INSERT_SQL = `INSERT INTO scheduling.routine_grant
  (id, user_id, routine_id, spec_hash, created_at, expires_at, commands, hosts, limits)
  VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb, $9::jsonb)`;
const ACTIVE_SQL = `SELECT routine_id, spec_hash, created_at, expires_at, commands, hosts, limits
  FROM scheduling.routine_grant
  WHERE routine_id = $1 AND user_id = $2 AND revoked_at IS NULL`;

export type RoutineGrantErrorCode = 'not_found' | 'invalid' | 'spec_changed';

export class RoutineGrantError extends Error {
  constructor(
    readonly code: RoutineGrantErrorCode,
    message: string,
    readonly field?: string,
  ) {
    super(message);
    this.name = 'RoutineGrantError';
  }
}

export interface IssueRoutineGrantInput {
  userId: string;
  routineId: string;
  specHash: string;
  commands: RoutineGrantCommand[];
  hosts: string[];
  limits: RoutineGrantLimits;
  ttlS: number;
}

export type StoredRoutineGrant = RoutineGrant;

export type RoutineGrantState = 'active' | 'expired' | 'spec_changed';

export interface RoutineGrantView {
  grant: StoredRoutineGrant;
  state: RoutineGrantState;
  now: number;
}

async function dbNow(c: pg.PoolClient): Promise<number> {
  const r = await c.query<{ now: string }>(NOW_SQL);
  return Number(r.rows[0]?.now);
}

interface LockedRoutine {
  agent_id: string;
  kind: 'schedule' | 'event';
  event_filter: Record<string, unknown> | null;
  prompt: string;
}

async function currentSpecHash(
  c: pg.PoolClient,
  userId: string,
  routineId: string,
  lock: boolean,
): Promise<string | null> {
  const r = await c.query<LockedRoutine>(lock ? LOCK_ROUTINE_SQL : SELECT_ROUTINE_SQL, [
    routineId,
    userId,
  ]);
  const row = r.rows[0];
  return row === undefined ? null : routineSpecHash(row);
}

async function lockedSpecHash(
  c: pg.PoolClient,
  userId: string,
  routineId: string,
): Promise<string> {
  const hash = await currentSpecHash(c, userId, routineId, true);
  if (hash === null) throw new RoutineGrantError('not_found', 'routine not found');
  return hash;
}

function parseGrant(input: IssueRoutineGrantInput, specHash: string, now: number): RoutineGrant {
  const parsed = routineGrantSchema.safeParse({
    routine_id: input.routineId,
    spec_hash: specHash,
    created_at: now,
    expires_at: now + input.ttlS,
    commands: input.commands,
    hosts: input.hosts,
    limits: input.limits,
  });
  if (parsed.success) return parsed.data;
  const issue = parsed.error.issues[0];
  throw new RoutineGrantError(
    'invalid',
    issue?.message ?? 'invalid grant',
    issue === undefined || issue.path.length === 0 ? 'grant' : issue.path.map(String).join('.'),
  );
}

async function insertGrant(c: pg.PoolClient, userId: string, g: RoutineGrant): Promise<void> {
  await c.query(INSERT_SQL, [
    ulid(),
    userId,
    g.routine_id,
    g.spec_hash,
    g.created_at,
    g.expires_at,
    JSON.stringify(g.commands),
    JSON.stringify(g.hosts),
    JSON.stringify(g.limits),
  ]);
}

export async function issueRoutineGrant(
  c: pg.PoolClient,
  input: IssueRoutineGrantInput,
): Promise<StoredRoutineGrant> {
  const current = await lockedSpecHash(c, input.userId, input.routineId);
  if (input.specHash !== current) {
    throw new RoutineGrantError(
      'spec_changed',
      'the routine changed; review it again',
      'spec_hash',
    );
  }
  if (!Number.isInteger(input.ttlS) || input.ttlS < 1 || input.ttlS > ROUTINE_GRANT_MAX_TTL_S) {
    throw new RoutineGrantError('invalid', 'ttl_s must be 1 to 30 days in seconds', 'ttl_s');
  }
  const now = await dbNow(c);
  const g = parseGrant(input, current, now);
  await c.query(REVOKE_SQL, [g.routine_id, input.userId, now]);
  await insertGrant(c, input.userId, g);
  return g;
}

export async function getActiveRoutineGrant(
  c: pg.PoolClient,
  userId: string,
  routineId: string,
): Promise<StoredRoutineGrant | null> {
  const r = await c.query<Record<string, unknown>>(ACTIVE_SQL, [routineId, userId]);
  const row = r.rows[0];
  if (row === undefined) return null;
  return routineGrantSchema.parse({
    ...row,
    created_at: Number(row['created_at']),
    expires_at: Number(row['expires_at']),
  });
}

export async function getRoutineGrantView(
  c: pg.PoolClient,
  userId: string,
  routineId: string,
): Promise<RoutineGrantView | null> {
  const grant = await getActiveRoutineGrant(c, userId, routineId);
  if (grant === null) return null;
  const now = await dbNow(c);
  const current = await currentSpecHash(c, userId, routineId, false);
  if (current !== grant.spec_hash) return { grant, state: 'spec_changed', now };
  return { grant, state: now >= grant.expires_at ? 'expired' : 'active', now };
}

export async function revokeRoutineGrant(
  c: pg.PoolClient,
  userId: string,
  routineId: string,
): Promise<boolean> {
  const now = await dbNow(c);
  const r = await c.query(REVOKE_SQL, [routineId, userId, now]);
  return (r.rowCount ?? 0) > 0;
}
