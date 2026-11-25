import { advanceCursor, lookbackFloor, readCursor } from '@magnet/db';
import type { HeldCursor } from '@magnet/db';
import type { Logger } from '@magnet/service-kit';
import { fireTrigger } from './fire.js';
import type { FireDeps, MatchedEvent, TriggerRow } from './fire.js';
import { isInternalEvent, matchesEvent } from './triggers.js';
import type { EventSpec } from './triggers.js';

/** Cursor name of the event drain. */
export const EVENT_CURSOR_NAME = 'task-scheduler-events';
/** Max due triggers fired per cron tick. */
export const CRON_BATCH_SIZE = 100;
/** Max events read per drain batch. */
export const EVENT_BATCH_SIZE = 200;

/** Dependencies of the loops. */
export interface LoopDeps extends FireDeps {
  /** Cursor row name; defaults to EVENT_CURSOR_NAME. */
  cursorName?: string;
}

const TRIGGER_COLUMNS =
  'id, user_id, agent_id, definition_version, kind, spec, goal, next_fire_at, routine_id, goal_author';
const SELECT_DUE = `SELECT ${TRIGGER_COLUMNS} FROM scheduling."trigger"
  WHERE kind = 'schedule' AND next_fire_at <= $1
  ORDER BY next_fire_at LIMIT ${String(CRON_BATCH_SIZE)}`;
const SELECT_USER_EVENT_TRIGGERS = `SELECT ${TRIGGER_COLUMNS} FROM scheduling."trigger"
  WHERE user_id = $1 AND kind = 'event'`;
// Cross-tenant read: row-level security (0110) admits only trigger.fired and non-internal types.
const SELECT_EVENTS = `SELECT id, user_id, type, source, payload, trust FROM event_log.event
  WHERE ($1::text IS NULL OR id > $1) ORDER BY id LIMIT ${String(EVENT_BATCH_SIZE)}`;

interface EventRow {
  id: string;
  user_id: string;
  type: string;
  source: string;
  payload: unknown;
  trust: 'user' | 'system' | 'untrusted';
}

/**
 * Fire every schedule trigger that is due (cross-tenant scan, oldest first, bounded).
 * A failing fire is logged and does not stop the others.
 * @param deps - fire dependencies.
 * @returns the number of triggers fired.
 */
export async function cronTick(deps: LoopDeps): Promise<number> {
  const now = (deps.now ?? (() => new Date()))();
  const due = await deps.pool.query<TriggerRow>(SELECT_DUE, [now]);
  let fired = 0;
  for (const trigger of due.rows) {
    try {
      if ((await fireTrigger(deps, trigger)) === 'fired') fired += 1;
    } catch (error) {
      deps.logger.error(
        { event: 'cron.fire_failed', triggerId: trigger.id, err: String(error) },
        'cron fire failed',
      );
    }
  }
  return fired;
}

async function eventTriggers(
  deps: LoopDeps,
  cache: Map<string, TriggerRow[]>,
  userId: string,
): Promise<TriggerRow[]> {
  const cached = cache.get(userId);
  if (cached !== undefined) return cached;
  const res = await deps.pool.query<TriggerRow>(SELECT_USER_EVENT_TRIGGERS, [userId]);
  cache.set(userId, res.rows);
  return res.rows;
}

async function handleEvent(
  deps: LoopDeps,
  cache: Map<string, TriggerRow[]>,
  row: EventRow,
): Promise<number> {
  if (isInternalEvent(row)) return 0;
  const matchedEvent: MatchedEvent = row;
  let fired = 0;
  for (const trigger of await eventTriggers(deps, cache, row.user_id)) {
    if (!matchesEvent(trigger.spec as EventSpec, row)) continue;
    if ((await fireTrigger(deps, trigger, { matchedEvent })) === 'fired') fired += 1;
  }
  return fired;
}

/**
 * Handle a batch in order, then save the cursor once at the last handled row (advanceCursor);
 * also when a fire throws, so the rows before it are not handled again.
 * @param cursor - the held cursor of this drain.
 * @returns the number of triggers fired.
 */
async function handleBatch(
  deps: LoopDeps,
  cache: Map<string, TriggerRow[]>,
  rows: EventRow[],
  cursor: HeldCursor,
): Promise<number> {
  let last: string | undefined;
  let fired = 0;
  try {
    for (const row of rows) {
      fired += await handleEvent(deps, cache, row);
      last = row.id;
    }
  } finally {
    await advanceCursor(deps.pool, cursor, last);
  }
  return fired;
}

/**
 * Drain new events after the cursor (with ULID lookback) and fire matching event triggers.
 * Internal events are skipped. The cursor only advances past handled events and is saved once
 * per batch; a failing fire throws so the event is retried next drain (firing is idempotent per
 * matched event, so a crash mid-batch only re-handles that batch).
 * @param deps - fire dependencies and optional cursor name.
 * @returns the number of triggers fired.
 */
export async function eventDrain(deps: LoopDeps): Promise<number> {
  const name = deps.cursorName ?? EVENT_CURSOR_NAME;
  const cache = new Map<string, TriggerRow[]>();
  const cursor = { name, saved: await readCursor(deps.pool, name) };
  let after = lookbackFloor(cursor.saved);
  let count = EVENT_BATCH_SIZE;
  let fired = 0;
  while (count === EVENT_BATCH_SIZE) {
    const batch = await deps.pool.query<EventRow>(SELECT_EVENTS, [after]);
    count = batch.rows.length;
    fired += await handleBatch(deps, cache, batch.rows, cursor);
    after = batch.rows[count - 1]?.id ?? after;
  }
  return fired;
}

async function attempt(name: string, task: () => Promise<unknown>, logger: Logger): Promise<void> {
  try {
    await task();
  } catch (error) {
    logger.error({ event: 'loop.failed', loop: name, err: String(error) }, 'loop iteration failed');
  }
}

/** A periodic loop. */
export interface Loop {
  start(): void;
  /** Stop scheduling and wait for the in-flight iteration. */
  stop(): Promise<void>;
}

/**
 * Run `task` every `intervalMs` (next run scheduled after the previous finishes).
 * Errors are logged and the loop continues; nothing escapes as an unhandled rejection.
 * @param name - loop name for logs.
 * @param intervalMs - delay between iterations.
 * @param task - the work of one iteration.
 * @param logger - service logger.
 */
export function createLoop(
  name: string,
  intervalMs: number,
  task: () => Promise<unknown>,
  logger: Logger,
): Loop {
  let timer: NodeJS.Timeout | undefined;
  let inflight: Promise<void> = Promise.resolve();
  let stopped = true;
  const run = (): void => {
    timer = undefined;
    inflight = attempt(name, task, logger).then(() => {
      if (!stopped) timer = setTimeout(run, intervalMs);
    });
  };
  const stop = async (): Promise<void> => {
    stopped = true;
    if (timer !== undefined) clearTimeout(timer);
    await inflight;
  };
  const start = (): void => (void (stopped = false), run());
  return { start, stop };
}
