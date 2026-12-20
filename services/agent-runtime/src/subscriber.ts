import { CURSOR_LOOKBACK_MS, advanceCursor, lookbackFloor, readCursor } from '@magnet/db';
import type { HeldCursor } from '@magnet/db';
import { messageReceivedSchema } from '@magnet/runtime-contracts';
import type {
  AgentMessageLimits,
  MessageReceivedPayload,
  WorkItemWakeLimits,
} from '@magnet/runtime-contracts';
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
export { createEventSubscriberFromNow } from './subscriber-from-now.js';

export const CURSOR_NAME = 'message-router';
export const BATCH_SIZE = 100;
export const RETRY_BASE_MS = 1_000;
export const RETRY_MAX_MS = 60_000;

export interface SubscriberDeps {
  pool: pg.Pool;
  listenClientFactory: () => Promise<ListenClient>;
  agents: AgentsClient;
  temporal: WorkflowStarter;
  logger: Logger;
  newId?: () => string;
  cursorName?: string;
  agentMessageLimits?: AgentMessageLimits;
  roomMaxWakes?: number;
  guard?: GuardClient;
  workItemWakeLimits?: WorkItemWakeLimits;
  wakeRetry?: WakeRetryLimits;
  alerts?: AlertRecorder;
  now?: () => number;
}

export interface EventSubscriberSpec {
  cursorName: string;
  selectSql: string;
  types?: readonly string[];
  skipHandledReplays?: boolean;
  handle(deps: RoutingDeps, row: EventRow): Promise<boolean | void>;
  abandon?(deps: RoutingDeps, row: EventRow, error: unknown): Promise<void>;
  abandonMissingVersion?: boolean;
}

interface Attempts {
  count: number;
  firstAt: number;
}

interface DrainCtx {
  deps: RoutingDeps;
  name: string;
  spec: EventSubscriberSpec;
  tried: Map<string, Attempts>;
  handled: Set<string>;
}

export interface Subscriber {
  start(): Promise<void>;
  stop(): Promise<void>;
  drain(): Promise<void>;
}

export function selectEventsSql(type: string, trust: string, source?: string): string {
  const bySource = source === undefined ? '' : ` AND source = '${source}'`;
  return `SELECT id, user_id, payload FROM event_log.event
  WHERE ($1::text IS NULL OR id > $1) AND type = '${type}' AND trust = '${trust}'${bySource}
  ORDER BY id LIMIT ${String(BATCH_SIZE)}`;
}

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

export async function handleMessage(deps: RoutingDeps, row: EventRow): Promise<boolean> {
  const parsed = messageReceivedSchema.safeParse(row.payload);
  if (!parsed.success) {
    deps.logger.warn({ event: 'message.invalid', eventId: row.id }, 'skipping invalid event');
    return true;
  }
  const room = await loadRoom(deps, row.user_id, parsed.data.threadId);
  const ctx = room === undefined ? undefined : { room, eventId: row.id };
  const { targets, alsoNamed, missed } = await resolveTargets(deps, row.user_id, parsed.data, ctx);
  if (targets.length === 0) {
    deps.logger.warn({ event: 'message.no_target', eventId: row.id }, 'no target agent');
  }
  const correlationId = room === undefined ? null : row.id;
  await forEachConcurrently(targets, (agentId) =>
    createTask(deps, row, parsed.data, agentId, correlationId, alsoNamed),
  );
  return targets.length > 0 && !missed;
}

async function abandonOrRestart(
  ctx: { deps: RoutingDeps; spec: EventSubscriberSpec; tried: Map<string, Attempts> },
  row: EventRow,
  error: unknown,
): Promise<void> {
  try {
    await ctx.spec.abandon?.(ctx.deps, row, error);
  } catch (abandonError) {
    ctx.tried.delete(row.id);
    throw abandonError;
  }
}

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
  if (!noVersion) await abandonOrRestart(ctx, row, error);
  alertsOf(deps).record(EVENT_ABANDONED_ALERT, {
    ...{ subscriber: name, code: guardErrorCode(error), eventId: row.id, userId: row.user_id },
    ...{ attempts: attempts.count, ageMs: now - attempts.firstAt },
    ...abandonedWakeFields(error, row.payload),
  });
  return true;
}

async function handleOrAbandon(ctx: DrainCtx, row: EventRow): Promise<boolean> {
  try {
    return (await ctx.spec.handle(ctx.deps, row)) === true;
  } catch (error) {
    if (!(await abandoned(ctx, row, error))) throw error;
    return false;
  }
}

async function handleRow(ctx: DrainCtx, row: EventRow): Promise<void> {
  if (ctx.handled.has(row.id)) return;
  const complete = await handleOrAbandon(ctx, row);
  ctx.tried.delete(row.id);
  if (complete && ctx.spec.skipHandledReplays === true) ctx.handled.add(row.id);
}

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
