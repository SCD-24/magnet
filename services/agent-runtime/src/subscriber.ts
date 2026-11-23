import { CURSOR_LOOKBACK_MS, advanceCursor, lookbackFloor, readCursor } from '@magnet/db';
import type { HeldCursor } from '@magnet/db';
import { messageReceivedSchema } from '@magnet/runtime-contracts';
import type { AgentMessageLimits, MessageReceivedPayload } from '@magnet/runtime-contracts';
import type { Logger } from '@magnet/service-kit';
import type pg from 'pg';
import { ulid } from 'ulid';
import { createBackoff } from './backoff.js';
import { effectiveWakeRetry } from './config.js';
import type { WakeRetryLimits } from './config.js';
import { EVENT_ABANDONED_ALERT, alertsOf, guardErrorCode, isGuardFailure } from './guard-error.js';
import type { AlertRecorder } from './guard-error.js';
import type { GuardClient } from './agent-message-guard.js';
import { forEachConcurrently } from './concurrently.js';
import { createListener } from './listener.js';
import type { ListenClient } from './listener.js';
import { loadRoom, resolveRoomTargets } from './room-routing.js';
import type { HandleLookup, RoomTargets, RoomWakeContext } from './room-routing.js';
import { MissingActiveVersionError, abandonedWakeFields } from './routing-version.js';
import { createTask, trackMisses } from './routing.js';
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
  /**
   * Event types `selectSql` reads. A notification naming another type starts no drain; one
   * naming no type, and every notification when this is unset, does.
   */
  types?: readonly string[];
  /**
   * Skip a re-read event (cursor lookback) that this subscriber instance already handled to
   * completion: its handler resolved `true`, so no replay could do more for it. Kept in memory
   * only, so a crash forgets it and the next process re-handles the window, healing an event
   * left half done.
   */
  skipHandledReplays?: boolean;
  /**
   * Handle one event; throws to retry the batch on the next drain. Resolves `true` only when the
   * event is complete (see skipHandledReplays); any other value, or none, leaves it to be re-handled.
   */
  handle(deps: RoutingDeps, row: EventRow): Promise<boolean | void>;
  /**
   * Wake subscribers only: give up on an event whose Guard call kept failing (see
   * {@link WakeRetryLimits}) by recording that its wake was dropped; the cursor then moves past
   * it. Must fail closed: it throws when it cannot record, and the event is retried. Without it
   * (or for a failure that is not a Guard failure) an event is retried until it succeeds.
   */
  abandon?(deps: RoutingDeps, row: EventRow, error: unknown): Promise<void>;
  /** Also give up (same caps, then an alert) on an agent with no active version (#678). */
  abandonMissingVersion?: boolean;
}

/** Failed attempts at one event, kept across drain passes until it is handled or abandoned. */
interface Attempts {
  count: number;
  firstAt: number;
}

/** One drainer's state, kept across drain passes. */
interface DrainCtx {
  deps: RoutingDeps;
  name: string;
  spec: EventSubscriberSpec;
  tried: Map<string, Attempts>;
  /** Ids handled by this instance (skipHandledReplays only), while the lookback can re-read them. */
  handled: Set<string>;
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
 * @returns distinct agent ids (unknown skipped), in a room also the named members left unwoken;
 *   `missed` when a lookup answered NotFound or the room ignored a named non-member agent.
 */
export async function resolveTargets(
  deps: RoutingDeps,
  userId: string,
  payload: MessageReceivedPayload,
  room?: RoomWakeContext,
): Promise<RoomTargets & { missed: boolean }> {
  const { orSkip, missed } = trackMisses();
  if (room !== undefined) {
    const lookup: HandleLookup = (handle) => orSkip(deps.agents.resolveHandle({ userId, handle }));
    const { declined, ...found } = await resolveRoomTargets(deps, userId, payload, room, lookup);
    return { ...found, missed: missed() || declined };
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
  return { targets, alsoNamed: [], missed: missed() };
}

const MESSAGE_TYPE = 'message.received';
const SELECT_MESSAGES = selectEventsSql(MESSAGE_TYPE, 'user');

/**
 * Route one message.received event to its target agents' tasks.
 * @returns whether the event is complete: every addressed agent resolved and each task's workflow
 *   start awaited. No target or a miss (resolveTargets) is not: the lookback re-handles it.
 */
async function handleMessage(deps: RoutingDeps, row: EventRow): Promise<boolean> {
  const parsed = messageReceivedSchema.safeParse(row.payload);
  if (!parsed.success) {
    deps.logger.warn({ event: 'message.invalid', eventId: row.id }, 'skipping invalid event');
    // The payload never changes: no replay can route it.
    return true;
  }
  const room = await loadRoom(deps, row.user_id, parsed.data.threadId);
  const ctx = room === undefined ? undefined : { room, eventId: row.id };
  const { targets, alsoNamed, missed } = await resolveTargets(deps, row.user_id, parsed.data, ctx);
  if (targets.length === 0) {
    deps.logger.warn({ event: 'message.no_target', eventId: row.id }, 'no target agent');
  }
  // The tasks a room message wakes share one conversation: correlation id = the message event id.
  const correlationId = room === undefined ? null : row.id;
  // Every woken agent starts at once: one agent's slow start never delays the others.
  await forEachConcurrently(targets, (agentId) =>
    createTask(deps, row, parsed.data, agentId, correlationId, alsoNamed),
  );
  return targets.length > 0 && !missed;
}

/**
 * Whether to give up on an event whose handler just failed with `error`: a Guard failure (with an
 * abandon hook) or a missing active version (abandonMissingVersion), once attempts or time run out.
 */
async function abandoned(
  ctx: { deps: RoutingDeps; name: string; spec: EventSubscriberSpec; tried: Map<string, Attempts> },
  row: EventRow,
  error: unknown,
): Promise<boolean> {
  const { deps, name, spec, tried } = ctx;
  const noVersion =
    spec.abandonMissingVersion === true && error instanceof MissingActiveVersionError;
  if (!noVersion && (spec.abandon === undefined || !isGuardFailure(error))) return false;
  const now = (deps.now ?? Date.now)();
  const attempts = tried.get(row.id) ?? { count: 0, firstAt: now };
  attempts.count += 1;
  tried.set(row.id, attempts);
  const limits = effectiveWakeRetry(deps.wakeRetry);
  if (attempts.count < limits.maxAttempts && now - attempts.firstAt < limits.maxAgeMs) {
    return false;
  }
  if (!noVersion) await spec.abandon?.(deps, row, error);
  alertsOf(deps).record(EVENT_ABANDONED_ALERT, {
    ...{ subscriber: name, code: guardErrorCode(error), eventId: row.id, userId: row.user_id },
    ...{ attempts: attempts.count, ageMs: now - attempts.firstAt },
    ...abandonedWakeFields(error, row.payload),
  });
  return true;
}

/**
 * Handle one event; a Guard failure that has used up its retries abandons it instead.
 * @returns true only when the handler reported the event complete; false when it did not, or
 *   the event was abandoned.
 */
async function handleOrAbandon(ctx: DrainCtx, row: EventRow): Promise<boolean> {
  try {
    return (await ctx.spec.handle(ctx.deps, row)) === true;
  } catch (error) {
    if (!(await abandoned(ctx, row, error))) throw error;
    return false;
  }
}

/** Handle one event unless this instance already handled it to completion (skipHandledReplays). */
async function handleRow(ctx: DrainCtx, row: EventRow): Promise<void> {
  if (ctx.handled.has(row.id)) return;
  const complete = await handleOrAbandon(ctx, row);
  ctx.tried.delete(row.id);
  if (complete && ctx.spec.skipHandledReplays === true) ctx.handled.add(row.id);
}

/**
 * Handle a batch in order, then save the cursor once at the last handled row (advanceCursor);
 * also when a row throws, so the rows before it are not handled again.
 * @param cursor - the held cursor of this pass.
 */
async function handleBatch(ctx: DrainCtx, rows: EventRow[], cursor: HeldCursor): Promise<void> {
  let last: string | undefined;
  try {
    for (const row of rows) {
      await handleRow(ctx, row);
      last = row.id;
    }
  } finally {
    await advanceCursor(ctx.deps.pool, cursor, last);
  }
}

/** Forget handled ids at or below the read floor: no later pass can read them again. */
function forgetBelow(handled: Set<string>, floor: string | null): void {
  if (floor === null) return;
  for (const id of handled) if (id <= floor) handled.delete(id);
}

async function drainOnce(ctx: DrainCtx): Promise<void> {
  const cursor = { name: ctx.name, saved: await readCursor(ctx.deps.pool, ctx.name) };
  let after = lookbackFloor(cursor.saved);
  forgetBelow(ctx.handled, after);
  let count = BATCH_SIZE;
  while (count === BATCH_SIZE) {
    const batch = await ctx.deps.pool.query<EventRow>(ctx.spec.selectSql, [after]);
    count = batch.rows.length;
    await handleBatch(ctx, batch.rows, cursor);
    after = batch.rows[count - 1]?.id ?? after;
  }
}

/** One drain pass: errors are logged and schedule a backoff retry; success resets it. */
async function drainPass(ctx: DrainCtx, retry: ReturnType<typeof createBackoff>): Promise<void> {
  try {
    await drainOnce(ctx);
    retry.reset();
  } catch (error) {
    ctx.deps.logger.error({ event: 'drain.failed', err: String(error) }, 'drain failed');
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
  const ctx: DrainCtx = { deps, name, spec, tried: new Map(), handled: new Set() };
  const retry = createBackoff({ baseMs: RETRY_BASE_MS, maxMs: RETRY_MAX_MS }, () => {
    void drain();
  });
  const loop = async (): Promise<void> => {
    do {
      pending = false;
      await drainPass(ctx, retry);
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
    ...(spec.types === undefined ? {} : { types: spec.types }),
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
    types: [MESSAGE_TYPE],
    handle: handleMessage,
    skipHandledReplays: true,
    abandonMissingVersion: true,
  });
}
