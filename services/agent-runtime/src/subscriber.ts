import { CURSOR_LOOKBACK_MS, lookbackFloor, readCursor, saveCursor } from '@magnet/db';
import { messageReceivedSchema } from '@magnet/runtime-contracts';
import type { AgentMessageLimits, MessageReceivedPayload } from '@magnet/runtime-contracts';
import type { Logger } from '@magnet/service-kit';
import type pg from 'pg';
import { ulid } from 'ulid';
import { createBackoff } from './backoff.js';
import { DEFAULT_WAKE_RETRY_MAX_AGE_MS, DEFAULT_WAKE_RETRY_MAX_ATTEMPTS } from './config.js';
import type { WakeRetryLimits } from './config.js';
import { EVENT_ABANDONED_ALERT, alertsOf, guardErrorCode, isGuardFailure } from './guard-error.js';
import type { AlertRecorder } from './guard-error.js';
import type { GuardClient } from './agent-message-guard.js';
import { forEachConcurrently } from './concurrently.js';
import { createListener } from './listener.js';
import type { ListenClient } from './listener.js';
import { loadRoom, resolveRoomTargets } from './room-routing.js';
import type { RoomTargets, RoomWakeContext } from './room-routing.js';
import { createTask, orSkip } from './routing.js';
import type { AgentsClient, EventRow, RoutingDeps, WorkflowStarter } from './routing.js';

export type { ListenClient } from './listener.js';
export { CURSOR_LOOKBACK_MS, lookbackFloor };

/** Default cursor name of the message router. */
export const CURSOR_NAME = 'message-router';
/** Max events read per drain batch. */
export const BATCH_SIZE = 100;
/** First drain retry delay after a failure, ms. */
export const RETRY_BASE_MS = 1_000;
/** Drain retry delay cap, ms. */
export const RETRY_MAX_MS = 60_000;

/** Dependencies of the subscriber. */
export interface SubscriberDeps {
  pool: pg.Pool;
  listenClientFactory: () => Promise<ListenClient>;
  agents: AgentsClient;
  temporal: WorkflowStarter;
  logger: Logger;
  newId?: () => string;
  /** Cursor row name; defaults to the subscriber's own cursor name. */
  cursorName?: string;
  /** Agent message caps checked at delivery; the contract defaults apply when unset. */
  agentMessageLimits?: AgentMessageLimits;
  /** Max room members woken per room message; the config default applies when unset. */
  roomMaxWakes?: number;
  /** Policy Guard for agent-to-agent wakes (room @mentions); see agent-wake.ts. */
  guard?: GuardClient;
  /** Per-event retry cap of the wake subscribers; the config defaults apply when unset. */
  wakeRetry?: WakeRetryLimits;
  /** Receives agent_wake.* alerts; structured error logs when unset. */
  alerts?: AlertRecorder;
  /** Clock, ms since epoch, for the retry age cap (test seam); Date.now when unset. */
  now?: () => number;
}

/** What distinguishes one event subscriber from another. */
export interface EventSubscriberSpec {
  /** Default cursor row name. */
  cursorName: string;
  /** Query selecting up to BATCH_SIZE events after $1 (see selectEventsSql). */
  selectSql: string;
  /** Handle one event; throws to retry the batch on the next drain. */
  handle(deps: RoutingDeps, row: EventRow): Promise<void>;
  /**
   * Wake subscribers only: give up on an event whose Guard call kept failing (see
   * {@link WakeRetryLimits}) by recording that its wake was dropped; the cursor then moves past
   * it. Must fail closed: it throws when it cannot record, and the event is retried. Without it
   * (or for a failure that is not a Guard failure) an event is retried until it succeeds.
   */
  abandon?(deps: RoutingDeps, row: EventRow, error: unknown): Promise<void>;
}

/** Failed attempts at one event, kept across drain passes until it is handled or abandoned. */
interface Attempts {
  count: number;
  firstAt: number;
}

/** Subscriber handle. */
export interface Subscriber {
  start(): Promise<void>;
  stop(): Promise<void>;
  drain(): Promise<void>;
}

/**
 * SQL selecting the next batch of events of one type and trust after the cursor ($1).
 * @param type - event type; a code constant, never user input.
 * @param trust - event trust level; a code constant, never user input.
 */
export function selectEventsSql(type: string, trust: string): string {
  return `SELECT id, user_id, payload FROM event_log.event
  WHERE ($1::text IS NULL OR id > $1) AND type = '${type}' AND trust = '${trust}'
  ORDER BY id LIMIT ${String(BATCH_SIZE)}`;
}

/**
 * Resolve the agents an event addresses: targetAgentId, else mentions, else the default agent.
 * In a room (`room` given) the room's turn-taking rules apply instead: see resolveRoomTargets.
 * @param deps - routing dependencies.
 * @param userId - tenant id.
 * @param payload - parsed message.received payload.
 * @param room - the room the message was posted to; omitted for any other thread.
 * @returns distinct agent ids (unknown agents are skipped), and in a room the handles of the
 *   named members left unwoken (always empty outside a room).
 */
export async function resolveTargets(
  deps: RoutingDeps,
  userId: string,
  payload: MessageReceivedPayload,
  room?: RoomWakeContext,
): Promise<RoomTargets> {
  if (room !== undefined) {
    const lookup = (handle: string): Promise<string | undefined> =>
      orSkip(deps.agents.resolveHandle({ userId, handle }));
    return resolveRoomTargets(deps, userId, payload, room, lookup);
  }
  let ids: (string | undefined)[];
  if (payload.targetAgentId !== undefined) {
    ids = [await orSkip(deps.agents.getAgent({ userId, agentId: payload.targetAgentId }))];
  } else if (payload.mentions.length > 0) {
    ids = await Promise.all(
      payload.mentions.map((handle) => orSkip(deps.agents.resolveHandle({ userId, handle }))),
    );
  } else {
    ids = [await orSkip(deps.agents.getDefaultAgent({ userId }))];
  }
  const targets = [...new Set(ids.filter((id): id is string => id !== undefined))];
  return { targets, alsoNamed: [] };
}

const SELECT_MESSAGES = selectEventsSql('message.received', 'user');

async function handleMessage(deps: RoutingDeps, row: EventRow): Promise<void> {
  const parsed = messageReceivedSchema.safeParse(row.payload);
  if (!parsed.success) {
    deps.logger.warn({ event: 'message.invalid', eventId: row.id }, 'skipping invalid event');
    return;
  }
  const room = await loadRoom(deps, row.user_id, parsed.data.threadId);
  const ctx = room === undefined ? undefined : { room, eventId: row.id };
  const { targets, alsoNamed } = await resolveTargets(deps, row.user_id, parsed.data, ctx);
  if (targets.length === 0) {
    deps.logger.warn({ event: 'message.no_target', eventId: row.id }, 'no target agent');
  }
  // The tasks a room message wakes share one conversation: correlation id = the message event id.
  const correlationId = room === undefined ? null : row.id;
  // Every woken agent starts at once: one agent's slow start never delays the others.
  await forEachConcurrently(targets, (agentId) =>
    createTask(deps, row, parsed.data, agentId, correlationId, alsoNamed),
  );
}

/**
 * Whether to give up on an event whose handler just failed with `error`: only for a subscriber
 * with an abandon hook and a failed Guard call, once the event has failed the configured number
 * of attempts or for the configured time. Records the attempt, and on giving up abandons the event
 * (which throws if it cannot record the drop, so the event stays pending) and raises the alert.
 */
async function abandoned(
  ctx: { deps: RoutingDeps; name: string; spec: EventSubscriberSpec; tried: Map<string, Attempts> },
  row: EventRow,
  error: unknown,
): Promise<boolean> {
  const { deps, name, spec, tried } = ctx;
  if (spec.abandon === undefined || !isGuardFailure(error)) return false;
  const now = (deps.now ?? Date.now)();
  const attempts = tried.get(row.id) ?? { count: 0, firstAt: now };
  attempts.count += 1;
  tried.set(row.id, attempts);
  const limits = {
    maxAttempts: deps.wakeRetry?.maxAttempts ?? DEFAULT_WAKE_RETRY_MAX_ATTEMPTS,
    maxAgeMs: deps.wakeRetry?.maxAgeMs ?? DEFAULT_WAKE_RETRY_MAX_AGE_MS,
  };
  if (attempts.count < limits.maxAttempts && now - attempts.firstAt < limits.maxAgeMs) {
    return false;
  }
  await spec.abandon(deps, row, error);
  alertsOf(deps).record(EVENT_ABANDONED_ALERT, {
    ...{ subscriber: name, code: guardErrorCode(error), eventId: row.id, userId: row.user_id },
    ...{ attempts: attempts.count, ageMs: now - attempts.firstAt },
  });
  return true;
}

/** Handle one event; a Guard failure that has used up its retries abandons it instead. */
async function handleOrAbandon(
  ctx: { deps: RoutingDeps; name: string; spec: EventSubscriberSpec; tried: Map<string, Attempts> },
  row: EventRow,
): Promise<void> {
  try {
    await ctx.spec.handle(ctx.deps, row);
  } catch (error) {
    if (!(await abandoned(ctx, row, error))) throw error;
  }
}

async function drainOnce(
  deps: RoutingDeps,
  name: string,
  spec: EventSubscriberSpec,
  tried: Map<string, Attempts>,
): Promise<void> {
  let after = lookbackFloor(await readCursor(deps.pool, name));
  let count = BATCH_SIZE;
  while (count === BATCH_SIZE) {
    const batch = await deps.pool.query<EventRow>(spec.selectSql, [after]);
    count = batch.rows.length;
    for (const row of batch.rows) {
      await handleOrAbandon({ deps, name, spec, tried }, row);
      tried.delete(row.id);
      await saveCursor(deps.pool, name, row.id);
      after = row.id;
    }
  }
}

/** One drain pass: errors are logged and schedule a backoff retry; success resets it. */
async function drainPass(
  deps: RoutingDeps,
  name: string,
  spec: EventSubscriberSpec,
  retry: ReturnType<typeof createBackoff>,
  tried: Map<string, Attempts>,
): Promise<void> {
  try {
    await drainOnce(deps, name, spec, tried);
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
function createDrainer(deps: RoutingDeps, name: string, spec: EventSubscriberSpec): Drainer {
  let current: Promise<void> | undefined;
  let pending = false;
  const tried = new Map<string, Attempts>();
  const retry = createBackoff({ baseMs: RETRY_BASE_MS, maxMs: RETRY_MAX_MS }, () => {
    void drain();
  });
  const loop = async (): Promise<void> => {
    do {
      pending = false;
      await drainPass(deps, name, spec, retry, tried);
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
 * Create an event subscriber: LISTEN event_log, drain events after its own cursor.
 * @param deps - pool, LISTEN client factory, clients and logger.
 * @param spec - cursor name, event query and per-event handler.
 * @returns start/stop/drain controls.
 */
export function createEventSubscriber(deps: SubscriberDeps, spec: EventSubscriberSpec): Subscriber {
  const routing: RoutingDeps = { ...deps, newId: deps.newId ?? ulid };
  const { drain, cancelRetry } = createDrainer(routing, deps.cursorName ?? spec.cursorName, spec);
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

const SEED_CURSOR = `INSERT INTO runtime.subscription_cursor (name, last_event_id, updated_at)
  VALUES ($1, $2, now()) ON CONFLICT (name) DO NOTHING`;

/**
 * Create an event subscriber whose brand-new cursor starts at "now": events from before it
 * existed are not replayed. An existing cursor is left as it is.
 * @param deps - pool, LISTEN client factory, clients and logger.
 * @param spec - cursor name, event query and per-event handler.
 * @returns start/stop/drain controls.
 */
export function createEventSubscriberFromNow(
  deps: SubscriberDeps,
  spec: EventSubscriberSpec,
): Subscriber {
  const inner = createEventSubscriber(deps, spec);
  let seeded: Promise<unknown> | undefined;
  const seed = (): Promise<unknown> => {
    seeded ??= deps.pool.query(SEED_CURSOR, [deps.cursorName ?? spec.cursorName, ulid()]);
    return seeded;
  };
  return {
    start: async () => {
      await seed();
      await inner.start();
    },
    stop: () => inner.stop(),
    drain: async () => {
      await seed();
      await inner.drain();
    },
  };
}

/**
 * Create the message.received subscriber: LISTEN event_log, route events to tasks.
 * @param deps - pool, LISTEN client factory, clients and logger.
 * @returns start/stop/drain controls.
 */
export function createSubscriber(deps: SubscriberDeps): Subscriber {
  return createEventSubscriber(deps, {
    cursorName: CURSOR_NAME,
    selectSql: SELECT_MESSAGES,
    handle: handleMessage,
  });
}
