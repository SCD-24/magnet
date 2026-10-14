import { messageReceivedSchema } from '@magnet/runtime-contracts';
import type { Logger } from '@magnet/service-kit';
import type pg from 'pg';
import { decodeTime, encodeTime, ulid } from 'ulid';
import { createBackoff } from './backoff.js';
import { createListener } from './listener.js';
import type { ListenClient } from './listener.js';
import { createTask, resolveTargets } from './routing.js';
import type { AgentsClient, EventRow, RoutingDeps, WorkflowStarter } from './routing.js';

export type { ListenClient } from './listener.js';

/** Default cursor name of the message router. */
export const CURSOR_NAME = 'message-router';
/** Max events read per drain batch. */
export const BATCH_SIZE = 100;
/**
 * ULIDs are not commit-ordered: an event with a lower id can commit after the cursor
 * passed it. Each drain re-reads from this far before the cursor's timestamp; routing
 * is idempotent (unique task per source event, REJECT_DUPLICATE workflow ids).
 */
export const CURSOR_LOOKBACK_MS = 10_000;
/** First drain retry delay after a failure, ms. */
export const RETRY_BASE_MS = 1_000;
/** Drain retry delay cap, ms. */
export const RETRY_MAX_MS = 60_000;

const ULID_TIME_LEN = 10;
const ULID_RANDOM_LEN = 16;

/** Dependencies of the subscriber. */
export interface SubscriberDeps {
  pool: pg.Pool;
  listenClientFactory: () => Promise<ListenClient>;
  agents: AgentsClient;
  temporal: WorkflowStarter;
  logger: Logger;
  newId?: () => string;
  /** Cursor row name; defaults to CURSOR_NAME. */
  cursorName?: string;
}

/** Subscriber handle. */
export interface Subscriber {
  start(): Promise<void>;
  stop(): Promise<void>;
  drain(): Promise<void>;
}

const SELECT_EVENTS = `SELECT id, user_id, payload FROM event_log.event
  WHERE ($1::text IS NULL OR id > $1) AND type = 'message.received' AND trust = 'user'
  ORDER BY id LIMIT ${String(BATCH_SIZE)}`;

// GREATEST: the cursor never moves backwards, even with several replicas or lookback reprocessing.
const SAVE_CURSOR = `INSERT INTO runtime.subscription_cursor (name, last_event_id, updated_at)
  VALUES ($1, $2, now())
  ON CONFLICT (name) DO UPDATE SET
    last_event_id = GREATEST(runtime.subscription_cursor.last_event_id, EXCLUDED.last_event_id),
    updated_at = now()`;

/**
 * Smallest ULID lookback before the cursor's timestamp.
 * @param cursor - last handled event id, or null.
 * @returns the exclusive lower bound for the next read, or null to read from the start.
 */
export function lookbackFloor(cursor: string | null): string | null {
  if (cursor === null) return null;
  const ms = Math.max(decodeTime(cursor) - CURSOR_LOOKBACK_MS, 0);
  return encodeTime(ms, ULID_TIME_LEN) + '0'.repeat(ULID_RANDOM_LEN);
}

async function handleEvent(deps: RoutingDeps, row: EventRow): Promise<void> {
  const parsed = messageReceivedSchema.safeParse(row.payload);
  if (!parsed.success) {
    deps.logger.warn({ event: 'message.invalid', eventId: row.id }, 'skipping invalid event');
    return;
  }
  const targets = await resolveTargets(deps, row.user_id, parsed.data);
  if (targets.length === 0) {
    deps.logger.warn({ event: 'message.no_target', eventId: row.id }, 'no target agent');
  }
  for (const agentId of targets) {
    await createTask(deps, row, parsed.data, agentId);
  }
}

async function readCursor(pool: pg.Pool, name: string): Promise<string | null> {
  const res = await pool.query<{ last_event_id: string | null }>(
    'SELECT last_event_id FROM runtime.subscription_cursor WHERE name = $1',
    [name],
  );
  return res.rows[0]?.last_event_id ?? null;
}

async function drainOnce(deps: RoutingDeps, name: string): Promise<void> {
  let after = lookbackFloor(await readCursor(deps.pool, name));
  let count = BATCH_SIZE;
  while (count === BATCH_SIZE) {
    const batch = await deps.pool.query<EventRow>(SELECT_EVENTS, [after]);
    count = batch.rows.length;
    for (const row of batch.rows) {
      await handleEvent(deps, row);
      await deps.pool.query(SAVE_CURSOR, [name, row.id]);
      after = row.id;
    }
  }
}

/** One drain pass: errors are logged and schedule a backoff retry; success resets it. */
async function drainPass(
  deps: RoutingDeps,
  name: string,
  retry: ReturnType<typeof createBackoff>,
): Promise<void> {
  try {
    await drainOnce(deps, name);
    retry.reset();
  } catch (error) {
    deps.logger.error({ event: 'drain.failed', err: String(error) }, 'drain failed');
    retry.schedule();
  }
}

interface Drainer {
  drain(): Promise<void>;
  cancelRetry(): void;
}

/**
 * Create a serialized drain: concurrent calls coalesce into one follow-up pass.
 * Errors are logged, never thrown; the cursor only advances past handled events,
 * and a failed drain is retried with exponential backoff.
 */
function createDrainer(deps: RoutingDeps, name: string): Drainer {
  let current: Promise<void> | undefined;
  let pending = false;
  const retry = createBackoff({ baseMs: RETRY_BASE_MS, maxMs: RETRY_MAX_MS }, () => {
    void drain();
  });
  const loop = async (): Promise<void> => {
    do {
      pending = false;
      await drainPass(deps, name, retry);
    } while (pending);
  };
  const drain = (): Promise<void> => {
    if (current !== undefined) {
      pending = true;
      return current;
    }
    current = loop().finally(() => {
      current = undefined;
    });
    return current;
  };
  return { drain, cancelRetry: retry.cancel };
}

/**
 * Create the message.received subscriber: LISTEN event_log, route events to tasks.
 * @param deps - pool, LISTEN client factory, clients and logger.
 * @returns start/stop/drain controls.
 */
export function createSubscriber(deps: SubscriberDeps): Subscriber {
  const routing: RoutingDeps = { ...deps, newId: deps.newId ?? ulid };
  const { drain, cancelRetry } = createDrainer(routing, deps.cursorName ?? CURSOR_NAME);
  const listener = createListener({
    factory: deps.listenClientFactory,
    onWake: drain,
    logger: deps.logger,
  });
  return {
    start: listener.start,
    drain,
    async stop() {
      await listener.stop();
      cancelRetry();
      await drain();
    },
  };
}
