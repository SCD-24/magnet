import { withUserContext } from '@magnet/db';
import { nextFireAt } from '@magnet/runtime-contracts/schedule';
import type { Logger } from '@magnet/service-kit';
import type pg from 'pg';
import { ulid } from 'ulid';
import { isEnded } from './routine-ends.js';
import { idFloor } from './routine-gate.js';
import { parseTriggers, routineTrigger } from './triggers.js';
import type { DesiredTrigger, RoutineLike } from './triggers.js';

/** Agents requested per ListTriggerSources page. */
export const SYNC_PAGE_SIZE = 200;

/** One agent's triggers as returned by the registry. */
export interface TriggerSourceLike {
  agentId: string;
  userId: string;
  definitionVersion: number;
  triggersJson: Uint8Array;
}

/** Registry client surface used by the sync. */
export interface TriggerSourcesClient {
  listTriggerSources(req: { pageSize: number; pageToken: string }): Promise<{
    sources: TriggerSourceLike[];
    nextPageToken: string;
  }>;
}

/** Dependencies of the trigger sync. */
export interface SyncDeps {
  pool: pg.Pool;
  registry: TriggerSourcesClient;
  logger: Logger;
  now?: () => Date;
  newId?: () => string;
}

/** Counts from one sync pass. */
export interface SyncResult {
  agents: number;
  replaced: number;
  unchanged: number;
  failed: number;
  deleted: number;
  /** Routine triggers inserted or updated. */
  routinesSynced: number;
  /** Routine triggers already up to date. */
  routinesUnchanged: number;
  /** Routines whose trigger could not be synced. */
  routinesFailed: number;
  /** Routine triggers deleted (routine disabled, deleted or unusable). */
  routinesDeleted: number;
}

interface StoredRow {
  definition_version: number;
  kind: string;
  spec: unknown;
  goal: string | null;
}

/** Advisory-lock namespace serialising per-agent reconciles (distinct from fire.ts locks). */
const SYNC_LOCK_PREFIX = 'task-scheduler:sync:';
const LOCK_AGENT = 'SELECT pg_advisory_xact_lock(hashtext($1))';
const SELECT_AGENT_TRIGGERS =
  'SELECT definition_version, kind, spec, goal FROM scheduling."trigger" WHERE agent_id = $1 AND routine_id IS NULL';
const DELETE_AGENT_TRIGGERS =
  'DELETE FROM scheduling."trigger" WHERE agent_id = $1 AND routine_id IS NULL';
const INSERT_TRIGGER = `INSERT INTO scheduling."trigger"
  (id, user_id, agent_id, definition_version, kind, spec, goal, next_fire_at)
  VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`;
const SELECT_STORED_AGENTS =
  'SELECT DISTINCT agent_id, user_id FROM scheduling."trigger" WHERE id < $1 AND routine_id IS NULL';
const DELETE_AGENTS_TRIGGERS =
  'DELETE FROM scheduling."trigger" WHERE agent_id = ANY($1::text[]) AND id < $2 AND routine_id IS NULL';

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (typeof value === 'object' && value !== null) {
    const keys = Object.keys(value).sort();
    const rec = value as Record<string, unknown>;
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonical(rec[k])}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

function key(kind: string, spec: unknown, goal: string | null): string {
  return canonical([kind, spec, goal]);
}

function isUnchanged(stored: StoredRow[], version: number, desired: DesiredTrigger[]): boolean {
  if (stored.length !== desired.length) return false;
  if (stored.some((row) => row.definition_version !== version)) return false;
  const have = stored.map((r) => key(r.kind, r.spec, r.goal)).sort();
  const want = desired.map((d) => key(d.kind, d.spec, d.goal)).sort();
  return have.every((k, i) => k === want[i]);
}

async function insertRows(
  c: pg.PoolClient,
  deps: SyncDeps,
  src: TriggerSourceLike,
  desired: DesiredTrigger[],
): Promise<void> {
  const now = (deps.now ?? (() => new Date()))();
  for (const d of desired) {
    const next = d.kind === 'schedule' ? nextFireAt(d.spec.schedule, now) : null;
    const id = (deps.newId ?? ulid)();
    const params = [id, src.userId, src.agentId, src.definitionVersion, d.kind];
    await c.query(INSERT_TRIGGER, [...params, JSON.stringify(d.spec), d.goal, next]);
  }
}

/** Reconcile one agent; returns true when rows were replaced. */
async function reconcileAgent(deps: SyncDeps, src: TriggerSourceLike): Promise<boolean> {
  const { rows: desired, warnings } = parseTriggers(src.triggersJson, src.definitionVersion);
  for (const warning of warnings) {
    deps.logger.warn({ event: 'sync.trigger_skipped', agentId: src.agentId, warning }, 'skipped');
  }
  return withUserContext(deps.pool, src.userId, async (c) => {
    await c.query(LOCK_AGENT, [`${SYNC_LOCK_PREFIX}${src.agentId}`]);
    const stored = await c.query<StoredRow>(SELECT_AGENT_TRIGGERS, [src.agentId]);
    if (isUnchanged(stored.rows, src.definitionVersion, desired)) return false;
    await c.query(DELETE_AGENT_TRIGGERS, [src.agentId]);
    await insertRows(c, deps, src, desired);
    return true;
  });
}

/** Delete rows of unseen agents minted before the pass began (later rows belong to other replicas). */
async function deleteVanished(deps: SyncDeps, seen: Set<string>, floor: string): Promise<number> {
  const stored = await deps.pool.query<{ agent_id: string; user_id: string }>(
    SELECT_STORED_AGENTS,
    [floor],
  );
  const byUser = new Map<string, string[]>();
  for (const row of stored.rows) {
    if (seen.has(row.agent_id)) continue;
    byUser.set(row.user_id, [...(byUser.get(row.user_id) ?? []), row.agent_id]);
  }
  let deleted = 0;
  for (const [userId, agentIds] of byUser) {
    deleted += await withUserContext(deps.pool, userId, async (c) => {
      const res = await c.query(DELETE_AGENTS_TRIGGERS, [agentIds, floor]);
      return res.rowCount ?? 0;
    });
  }
  return deleted;
}

/** Routines requested per page of the routine scan. */
export const ROUTINE_PAGE_SIZE = 500;
/** Definition version stamped on routine trigger rows (they have no agent definition). */
const ROUTINE_DEFINITION_VERSION = 0;
const ROUTINE_LOCK_PREFIX = 'task-scheduler:sync:routine:';
const SELECT_ROUTINES = `SELECT id, user_id, agent_id, kind, cron, timezone, event_filter, prompt,
    prompt_author, ends_at
  FROM scheduling.routine WHERE enabled AND ($1::text IS NULL OR id > $1::text)
  ORDER BY id LIMIT $2`;
const SELECT_ROUTINE_TRIGGER =
  'SELECT id, agent_id, kind, spec, goal, goal_author FROM scheduling."trigger" WHERE routine_id = $1';
const INSERT_ROUTINE_TRIGGER = `INSERT INTO scheduling."trigger"
  (id, user_id, agent_id, definition_version, kind, spec, goal, next_fire_at, routine_id,
   goal_author)
  VALUES ($1, $2, $3, ${String(ROUTINE_DEFINITION_VERSION)}, $4, $5, $6, $7, $8, $9)`;
const UPDATE_ROUTINE_TRIGGER = `UPDATE scheduling."trigger"
  SET agent_id = $2, kind = $3, spec = $4, goal = $5, next_fire_at = $6, goal_author = $7
  WHERE id = $1`;
// Only the author differs (the first sync after 0226 fills it): next_fire_at must not move.
const UPDATE_ROUTINE_TRIGGER_AUTHOR =
  'UPDATE scheduling."trigger" SET goal_author = $2 WHERE id = $1';
const SELECT_ROUTINE_TRIGGERS_BEFORE =
  'SELECT id, user_id, routine_id FROM scheduling."trigger" WHERE routine_id IS NOT NULL AND id < $1';
const DELETE_ROUTINE_TRIGGERS =
  'DELETE FROM scheduling."trigger" WHERE id = ANY($1::text[]) AND routine_id IS NOT NULL AND id < $2';

interface RoutineRow extends RoutineLike {
  user_id: string;
  agent_id: string;
  /** Who wrote `prompt`: `user` or `agent:<id>` (0071). Copied to the trigger with the goal. */
  prompt_author: string;
  ends_at: Date | null;
}

interface RoutineTriggerRow {
  id: string;
  agent_id: string;
  kind: string;
  spec: unknown;
  goal: string | null;
  goal_author: string | null;
}

/** Upsert the routine's trigger row; returns true when a row was written. */
async function upsertRoutine(
  deps: SyncDeps,
  routine: RoutineRow,
  desired: DesiredTrigger,
): Promise<boolean> {
  return withUserContext(deps.pool, routine.user_id, async (c) => {
    await c.query(LOCK_AGENT, [`${ROUTINE_LOCK_PREFIX}${routine.id}`]);
    const found = await c.query<RoutineTriggerRow>(SELECT_ROUTINE_TRIGGER, [routine.id]);
    const stored = found.rows[0];
    const same =
      stored !== undefined &&
      stored.agent_id === routine.agent_id &&
      key(stored.kind, stored.spec, stored.goal) === key(desired.kind, desired.spec, desired.goal);
    if (same && stored.goal_author === routine.prompt_author) return false;
    if (same) {
      await c.query(UPDATE_ROUTINE_TRIGGER_AUTHOR, [stored.id, routine.prompt_author]);
      return true;
    }
    await writeRoutineTrigger(c, deps, routine, desired, stored?.id);
    return true;
  });
}

/** Insert (no `existingId`) or update the routine's trigger row. */
async function writeRoutineTrigger(
  c: pg.PoolClient,
  deps: SyncDeps,
  routine: RoutineRow,
  desired: DesiredTrigger,
  existingId: string | undefined,
): Promise<void> {
  const now = (deps.now ?? (() => new Date()))();
  const next = desired.kind === 'schedule' ? nextFireAt(desired.spec.schedule, now) : null;
  const spec = JSON.stringify(desired.spec);
  if (existingId === undefined) {
    const ids = [(deps.newId ?? ulid)(), routine.user_id, routine.agent_id, desired.kind, spec];
    const goal = [desired.goal, next, routine.id, routine.prompt_author];
    await c.query(INSERT_ROUTINE_TRIGGER, [...ids, ...goal]);
  } else {
    const set = [existingId, routine.agent_id, desired.kind, spec, desired.goal, next];
    await c.query(UPDATE_ROUTINE_TRIGGER, [...set, routine.prompt_author]);
  }
}

/** Delete routine trigger rows (minted before `floor`) whose routine is no longer desired. */
async function deleteStaleRoutineTriggers(
  deps: SyncDeps,
  desired: Set<string>,
  floor: string,
): Promise<number> {
  const stored = await deps.pool.query<{ id: string; user_id: string; routine_id: string }>(
    SELECT_ROUTINE_TRIGGERS_BEFORE,
    [floor],
  );
  const byUser = new Map<string, string[]>();
  for (const row of stored.rows) {
    if (desired.has(row.routine_id)) continue;
    byUser.set(row.user_id, [...(byUser.get(row.user_id) ?? []), row.id]);
  }
  let deleted = 0;
  for (const [userId, ids] of byUser) {
    deleted += await withUserContext(deps.pool, userId, async (c) => {
      const res = await c.query(DELETE_ROUTINE_TRIGGERS, [ids, floor]);
      return res.rowCount ?? 0;
    });
  }
  return deleted;
}

/** Upsert one routine's row; returns whether it was written, or null on failure. */
async function tryUpsert(
  deps: SyncDeps,
  routine: RoutineRow,
  built: DesiredTrigger,
): Promise<boolean | null> {
  try {
    return await upsertRoutine(deps, routine, built);
  } catch (error) {
    const fields = { event: 'sync.routine_failed', routineId: routine.id, err: String(error) };
    deps.logger.error(fields, 'routine sync failed');
    return null;
  }
}

async function syncRoutine(
  deps: SyncDeps,
  routine: RoutineRow,
  desired: Set<string>,
  result: SyncResult,
): Promise<void> {
  if (isEnded(routine, (deps.now ?? (() => new Date()))())) return;
  const built = routineTrigger(routine);
  if (typeof built === 'string') {
    deps.logger.warn(
      { event: 'sync.routine_skipped', routineId: routine.id, warning: built },
      'skipped',
    );
    return;
  }
  // A failed routine keeps its previous row (if any): it stays desired, so it is never pruned.
  desired.add(routine.id);
  const written = await tryUpsert(deps, routine, built);
  if (written === null) result.routinesFailed += 1;
  else if (written) result.routinesSynced += 1;
  else result.routinesUnchanged += 1;
}

/**
 * Sync enabled routines (scheduling.routine) into scheduling."trigger": one row per routine
 * (routine_id set; schedule `CRON_TZ=<tz> <cron>` or the event filter; goal = prompt). Rows of
 * disabled, deleted or unusable routines are deleted. Definition triggers (routine_id NULL)
 * are never touched. Deletion is skipped after a failed scan.
 * @param deps - pool and logger.
 * @param result - counters to update.
 */
async function syncRoutines(deps: SyncDeps, result: SyncResult): Promise<void> {
  const floor = idFloor(Date.now());
  const desired = new Set<string>();
  let after: string | null = null;
  let count = ROUTINE_PAGE_SIZE;
  while (count === ROUTINE_PAGE_SIZE) {
    const page: pg.QueryResult<RoutineRow> = await deps.pool.query<RoutineRow>(SELECT_ROUTINES, [
      after,
      ROUTINE_PAGE_SIZE,
    ]);
    for (const routine of page.rows) await syncRoutine(deps, routine, desired, result);
    count = page.rows.length;
    after = page.rows.at(-1)?.id ?? after;
  }
  if (result.routinesFailed === 0) {
    result.routinesDeleted = await deleteStaleRoutineTriggers(deps, desired, floor);
  }
}

async function syncPage(
  deps: SyncDeps,
  sources: TriggerSourceLike[],
  seen: Set<string>,
  result: SyncResult,
): Promise<void> {
  for (const src of sources) {
    seen.add(src.agentId);
    result.agents += 1;
    try {
      const replaced = await reconcileAgent(deps, src);
      if (replaced) result.replaced += 1;
      else result.unchanged += 1;
    } catch (error) {
      result.failed += 1;
      deps.logger.error(
        { event: 'sync.agent_failed', agentId: src.agentId, err: String(error) },
        'agent sync failed',
      );
    }
  }
}

function emptyResult(): SyncResult {
  return {
    agents: 0,
    replaced: 0,
    unchanged: 0,
    failed: 0,
    deleted: 0,
    routinesSynced: 0,
    routinesUnchanged: 0,
    routinesFailed: 0,
    routinesDeleted: 0,
  };
}

/** Run the routine pass; a failure is logged so the registry sync still runs. */
async function syncRoutinesSafely(deps: SyncDeps, result: SyncResult): Promise<void> {
  try {
    await syncRoutines(deps, result);
  } catch (error) {
    result.routinesFailed += 1;
    deps.logger.error({ event: 'sync.routines_failed', err: String(error) }, 'routine scan failed');
  }
}

/**
 * Sync deployed agents' triggers from the registry, and enabled routines, into scheduling."trigger".
 * A registry error aborts the pass (propagates) before anything is pruned; rows of agents
 * the registry no longer returns are deleted only after a complete, failure-free pass.
 * @param deps - pool, registry client, logger.
 * @returns counts of the pass.
 * @throws when a registry page cannot be fetched.
 */
export async function syncTriggers(deps: SyncDeps): Promise<SyncResult> {
  const result = emptyResult();
  await syncRoutinesSafely(deps, result);
  const seen = new Set<string>();
  const floor = idFloor(Date.now());
  let pageToken = '';
  do {
    const page = await deps.registry.listTriggerSources({ pageSize: SYNC_PAGE_SIZE, pageToken });
    await syncPage(deps, page.sources, seen, result);
    pageToken = page.nextPageToken;
  } while (pageToken !== '');
  if (result.failed === 0) result.deleted = await deleteVanished(deps, seen, floor);
  deps.logger.info({ event: 'sync.done', ...result }, 'trigger sync done');
  return result;
}
