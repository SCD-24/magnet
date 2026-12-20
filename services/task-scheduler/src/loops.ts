import { advanceCursor, lookbackFloor, readCursor } from '@magnet/db';
import type { HeldCursor } from '@magnet/db';
import type { Logger } from '@magnet/service-kit';
import { fireTrigger } from './fire.js';
import type { FireDeps, MatchedEvent, TriggerRow } from './fire.js';
import { isInternalEvent, matchesEvent } from './triggers.js';
import type { EventSpec } from './triggers.js';

export const EVENT_CURSOR_NAME = 'task-scheduler-events';
export const CRON_BATCH_SIZE = 100;
export const EVENT_BATCH_SIZE = 200;

export interface LoopDeps extends FireDeps {
  cursorName?: string;
}

const TRIGGER_COLUMNS =
  'id, user_id, agent_id, definition_version, kind, spec, goal, next_fire_at, routine_id, goal_author';
const SELECT_DUE = `SELECT ${TRIGGER_COLUMNS} FROM scheduling."trigger"
  WHERE kind = 'schedule' AND next_fire_at <= $1
  ORDER BY next_fire_at LIMIT ${String(CRON_BATCH_SIZE)}`;
const SELECT_USER_EVENT_TRIGGERS = `SELECT ${TRIGGER_COLUMNS} FROM scheduling."trigger"
  WHERE user_id = $1 AND kind = 'event'`;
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

export interface Loop {
  start(): void;
  stop(): Promise<void>;
}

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
