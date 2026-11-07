/**
 * BrainAdmin threshold RPC handlers (proto/platform/v1/brain.proto): list the brain's tunable
 * thresholds, lock one (optionally at a value inside its band), unlock it, and read the change
 * log. Every query runs in withUserContext(user_id) as brain_writer, so RLS scopes it to the
 * tenant. Callers are the same as the other BrainAdmin RPCs (ADMIN_CALLERS).
 */
import { Code, ConnectError } from '@connectrpc/connect';
import type { HandlerContext } from '@connectrpc/connect';
import { withUserContext } from '@magnet/db';
import { requireCaller } from '@magnet/service-kit';
import type { Logger } from '@magnet/service-kit';
import type pg from 'pg';
import { ulid } from 'ulid';
import { ADMIN_CALLERS } from './admin.js';
import { TUNABLE } from './brain/thresholds.js';
import { isWholeNumber } from './brain/thresholds-load.js';
import type { Tunable } from './brain/thresholds.js';
import { ULID_PATTERN } from './context.js';

/** Changes returned when the request names no limit. */
export const DEFAULT_CHANGE_LIMIT = 50;
/** Most changes one call returns. */
export const MAX_CHANGE_LIMIT = 200;

// inBrain and the job lock are copies of brain-admin.ts (JOB_LOCK_SQL :76, inBrain :156, the
// `brain.job:<user>` key :309) and brain/job.ts:257: that file imports this one and is not ours
// to change. A test holds the same key from a second connection, so drift fails it.
const JOB_LOCK_SQL = 'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))';
const jobLockKey = (userId: string): string => `brain.job:${userId}`;

const LIST_SQL = `SELECT name, value, locked, reason, updated_at FROM brain.threshold`;
const CURRENT_SQL = 'SELECT value FROM brain.threshold WHERE name = $1';
const UPSERT_SQL = `INSERT INTO brain.threshold (user_id, name, value, floor, ceiling, locked, reason)
  VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT (user_id, name)
  DO UPDATE SET value = EXCLUDED.value, floor = EXCLUDED.floor, ceiling = EXCLUDED.ceiling,
    locked = EXCLUDED.locked, reason = EXCLUDED.reason, updated_at = now()
  RETURNING name, value, locked, reason, updated_at`;
const CHANGE_SQL = `INSERT INTO brain.threshold_change (id, user_id, name, old_value, new_value, reason, kind)
  VALUES ($1, $2, $3, $4, $5, $6, $7)`;
const CHANGES_SQL = `SELECT id, name, old_value, new_value, reason, kind, at
  FROM brain.threshold_change ORDER BY at DESC, id DESC LIMIT $1`;

interface ThresholdRow {
  name: string;
  value: number;
  locked: boolean;
  reason: string;
  updated_at: Date;
}
interface ChangeRow {
  id: string;
  name: string;
  old_value: number;
  new_value: number;
  reason: string;
  kind: string;
  at: Date;
}
export interface UserReq {
  userId: string;
}
export type LockReq = UserReq & { name: string; value?: number | undefined };
export type NameReq = UserReq & { name: string };
export type ChangesReq = UserReq & { limit: number };
interface Deps {
  readonly pool: pg.Pool;
  readonly logger: Logger;
}

const invalid = (msg: string): ConnectError => new ConnectError(msg, Code.InvalidArgument);

function checkUser(userId: string): void {
  if (!ULID_PATTERN.test(userId)) throw invalid('user_id must be a ULID');
}

function tunableOf(name: string): Tunable {
  const tunable = TUNABLE.find((t) => t.name === name);
  if (tunable === undefined) throw new ConnectError('not_found', Code.NotFound);
  return tunable;
}

/** One transaction under the user's RLS context, as brain_writer (a fixed role name). */
function inBrain<T>(pool: pg.Pool, userId: string, fn: (c: pg.PoolClient) => Promise<T>) {
  return withUserContext(pool, userId, async (c) => {
    await c.query('SET LOCAL ROLE brain_writer');
    return fn(c);
  });
}

function toThreshold(t: Tunable, row: ThresholdRow | undefined) {
  return {
    name: t.name,
    value: row === undefined ? t.defaultValue : Number(row.value),
    floor: t.floor,
    ceiling: t.ceiling,
    locked: row?.locked ?? false,
    defaultValue: t.defaultValue,
    reason: row === undefined ? 'default' : row.reason,
    updatedAt: row === undefined ? '' : row.updated_at.toISOString(),
  };
}

async function listThresholds({ pool }: Deps, req: UserReq) {
  checkUser(req.userId);
  const rows = await inBrain(
    pool,
    req.userId,
    async (c) => (await c.query<ThresholdRow>(LIST_SQL)).rows,
  );
  const byName = new Map(rows.map((r) => [r.name, r]));
  return { thresholds: TUNABLE.map((t) => toThreshold(t, byName.get(t.name))) };
}

/** Inside the user's transaction, under the job lock: store the threshold and log the change. */
async function writeLocked(c: pg.PoolClient, req: LockReq, t: Tunable, locked: boolean) {
  const kind = locked ? 'locked' : 'unlocked';
  await c.query(JOB_LOCK_SQL, [jobLockKey(req.userId)]);
  const stored = (await c.query<{ value: number }>(CURRENT_SQL, [t.name])).rows[0];
  const before = stored === undefined ? t.defaultValue : Number(stored.value);
  const after = req.value ?? before;
  const params = [req.userId, t.name, after, t.floor, t.ceiling, locked, kind];
  const saved = (await c.query<ThresholdRow>(UPSERT_SQL, params)).rows[0];
  await c.query(CHANGE_SQL, [ulid(), req.userId, t.name, before, after, kind, kind]);
  return saved;
}

/** Set `locked` on one threshold (at `value`, else its current value) under the job lock. */
async function setLocked({ pool, logger }: Deps, req: LockReq, locked: boolean) {
  checkUser(req.userId);
  const tunable = tunableOf(req.name);
  const { value } = req;
  if (
    value !== undefined &&
    !(Number.isFinite(value) && tunable.floor <= value && value <= tunable.ceiling)
  ) {
    throw invalid(`value must be between ${String(tunable.floor)} and ${String(tunable.ceiling)}`);
  }
  if (value !== undefined && isWholeNumber(tunable.name) && !Number.isInteger(value)) {
    throw invalid(`${tunable.name} must be a whole number`);
  }
  const row = await inBrain(pool, req.userId, (c) => writeLocked(c, req, tunable, locked));
  const kind = locked ? 'locked' : 'unlocked';
  logger.info(
    { event: `brain.admin.threshold_${kind}`, userId: req.userId, name: tunable.name },
    `brain threshold ${kind}`,
  );
  return toThreshold(tunable, row);
}

async function listThresholdChanges({ pool }: Deps, req: ChangesReq) {
  checkUser(req.userId);
  const limit = req.limit === 0 ? DEFAULT_CHANGE_LIMIT : Math.min(req.limit, MAX_CHANGE_LIMIT);
  const rows = await inBrain(
    pool,
    req.userId,
    async (c) => (await c.query<ChangeRow>(CHANGES_SQL, [limit])).rows,
  );
  return {
    changes: rows.map((r) => ({
      id: r.id,
      name: r.name,
      oldValue: Number(r.old_value),
      newValue: Number(r.new_value),
      reason: r.reason,
      kind: r.kind,
      at: r.at.toISOString(),
    })),
  };
}

/**
 * Build the threshold RPC handlers of the BrainAdmin service (platform-api only).
 * @param pool - pg pool whose login can SET ROLE brain_writer.
 * @param logger - structured logger for lock and unlock events (ids and names only).
 * @returns handler implementations for the four threshold RPCs.
 */
export function thresholdHandlers(pool: pg.Pool, logger: Logger) {
  const deps: Deps = { pool, logger };
  const guard =
    <Req, Res>(run: (d: Deps, req: Req) => Promise<Res>) =>
    async (req: Req, ctx: HandlerContext): Promise<Res> => {
      requireCaller(ctx, ADMIN_CALLERS);
      return run(deps, req);
    };
  return {
    listThresholds: guard(listThresholds),
    lockThreshold: guard((d, req: LockReq) => setLocked(d, req, true)),
    unlockThreshold: guard((d, req: NameReq) => setLocked(d, req, false)),
    listThresholdChanges: guard(listThresholdChanges),
  };
}
