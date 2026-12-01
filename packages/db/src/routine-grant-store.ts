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

/**
 * Store of the per-routine grant of #860 section 1 (contract: `routineGrantSchema` in
 * `@magnet/runtime-contracts`). It stores and reads grants; nothing here allows or refuses a call.
 *
 * - `created_at` and `expires_at` come from the database clock and the caller's `ttlS`, never from
 *   a client value (infosec N3).
 * - `spec_hash` ({@link routineSpecHash}: agent, kind, event filter and prompt) is computed here
 *   from the stored routine, and the caller must name the hash it showed the user, so the user
 *   consents to the routine that is then stored. The cron schedule, timezone and delivery are not
 *   in that hash; `updateRoutine` revokes the active grant when one of them changes (infosec L2).
 * - A grant is never rewritten. Issuing a new one revokes the active one in the same transaction.
 *   There is at most one active grant per routine (a unique index).
 */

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

/** Why a grant call failed. `spec_changed`: the routine is not the one the user saw. */
export type RoutineGrantErrorCode = 'not_found' | 'invalid' | 'spec_changed';

/** Typed failure of a routine-grant store call. */
export class RoutineGrantError extends Error {
  /** @param code - failure class. @param message - human text. @param field - offending field. */
  constructor(
    readonly code: RoutineGrantErrorCode,
    message: string,
    readonly field?: string,
  ) {
    super(message);
    this.name = 'RoutineGrantError';
  }
}

/** What the user chooses; the store adds the routine, hash and times. */
export interface IssueRoutineGrantInput {
  userId: string;
  routineId: string;
  /** The {@link routineSpecHash} the user was shown; must equal the routine's current one. */
  specHash: string;
  commands: RoutineGrantCommand[];
  hosts: string[];
  limits: RoutineGrantLimits;
  /** Seconds the grant lives from now; 1 to {@link ROUTINE_GRANT_MAX_TTL_S}. */
  ttlS: number;
}

/** A grant and its revocation state as the user sees it. */
export type StoredRoutineGrant = RoutineGrant;

/**
 * Where an active (not revoked) grant stands now. `spec_changed`: the routine's agent, kind,
 * event filter or prompt is no longer the one the user granted, so the grant covers nothing (shown
 * before `expired` because the user must review the routine again, not only renew). `expired`:
 * `expires_at` has passed. `active`: neither.
 */
export type RoutineGrantState = 'active' | 'expired' | 'spec_changed';

/** An active grant with its {@link RoutineGrantState} and the database clock it was judged by. */
export interface RoutineGrantView {
  grant: StoredRoutineGrant;
  state: RoutineGrantState;
  /** The database clock, epoch seconds, the same clock as `created_at` and `expires_at`. */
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

/** The routine's current `spec_hash`, or null when the user has no such routine. */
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

/** The grant the contract allows for `input` at `now`, or `invalid` naming the first bad field. */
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

/**
 * Issue a grant for a routine, revoking the routine's active grant first. The routine row is
 * locked, so a concurrent edit or second issue waits, and the hash is of the routine that
 * stays stored.
 * @param c - client already inside a user-context transaction.
 * @param input - the user's choice and the spec hash they saw.
 * @throws RoutineGrantError `not_found` (no such routine for the user), `spec_changed` (the
 *   routine is not the one the user saw), `invalid` (the grant breaks the contract).
 */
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

/**
 * The routine's active (not revoked) grant, or null. An expired grant is still returned: whether
 * it covers a call, and whether the prompt still matches, is `routineGrantCovers`' decision. A
 * stored row that no longer parses is an error, not a grant.
 * @param c - client already inside a user-context transaction.
 * @param userId - owner.
 * @param routineId - routine.
 */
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

/**
 * The routine's active (not revoked) grant with its state at the database clock, or null when the
 * routine has none (or is not the user's). The state is for display: whether a call is covered is
 * still `routineGrantCovers`' decision, made by whoever enforces it.
 * @param c - client already inside a user-context transaction.
 * @param userId - owner.
 * @param routineId - routine.
 */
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

/**
 * Revoke the routine's active grant.
 * @param c - client already inside a user-context transaction.
 * @param userId - owner.
 * @param routineId - routine.
 * @returns true when a grant was active and is now revoked.
 */
export async function revokeRoutineGrant(
  c: pg.PoolClient,
  userId: string,
  routineId: string,
): Promise<boolean> {
  const now = await dbNow(c);
  const r = await c.query(REVOKE_SQL, [routineId, userId, now]);
  return (r.rowCount ?? 0) > 0;
}
