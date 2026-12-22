import type { ActionOutcome } from '@magnet/guard-proto';
import { withUserContext } from '@magnet/db';
import { EVENT_TYPES, workItemTransitionedPayloadSchema } from '@magnet/runtime-contracts';
import type {
  AgentMessageDroppedPayload,
  WorkItemTransitionedPayload,
} from '@magnet/runtime-contracts';
import type pg from 'pg';
import { deriveRequestId } from './agent-message-recipients.js';
import {
  alreadyWoken,
  guardAgentWakeClosed,
  recordWakeHeld,
  senderHandleOf,
  wakeAgent,
} from './agent-wake.js';
import type { WakeHoldReason, WakeVerdict } from './agent-wake.js';
import { forEachConcurrently } from './concurrently.js';
import { alertsOf } from './guard-error.js';
import { heldBeforeAsking } from './room-pause-state.js';
import type { EventRow, RoutingDeps } from './routing.js';
import { createEventSubscriberFromNow, selectEventsSql } from './subscriber.js';
import type { Subscriber, SubscriberDeps } from './subscriber.js';
import { MissingActiveVersionError } from './routing-version.js';
import { ownerRoom } from './work-item-notice.js';
import { recipientOptedOut } from './work-item-opt-out.js';
import { recordRuntimeFact } from './work-item-runtime-fact.js';
import {
  frameWorkItem,
  workItemAgentIds,
  workItemSnapshotSchema,
  workItemWakeTainted,
} from './work-item-frame.js';
import type { WorkItemFrameInput, WorkItemSnapshot } from './work-item-frame.js';

export const WORK_ITEM_CURSOR_NAME = 'work-item-router';

export const WORK_ITEM_TAINT_LABEL = 'web';

const SELECT_TRANSITIONS = selectEventsSql(EVENT_TYPES.workItemTransitioned, 'system').replace(
  "AND trust = 'system'",
  "AND trust = 'system' AND source = 'agent-runtime'",
);

const SELECT_SNAPSHOT = 'SELECT runtime.work_item_snapshot($1, $2) AS snapshot';
const SELECT_ACTOR_VERSION = 'SELECT definition_version FROM runtime.task WHERE id = $1';

const SELECT_OPEN_WAKE = `SELECT 1 FROM runtime.task t
  JOIN event_log.event e ON e.id = t.source_event_id AND e.user_id = t.user_id
  WHERE t.user_id = $1 AND t.owner_agent_id = $2 AND t.work_item_id = $3
    AND t.status = 'queued' AND e.type = '${EVENT_TYPES.workItemTransitioned}'
    AND t.source_event_id <> $4
  LIMIT 1`;

const SELECT_ITEM_THREAD = `SELECT e.payload->>'threadId' AS thread_id
  FROM runtime.task t
  JOIN event_log.event se ON se.id = t.source_event_id AND se.user_id = t.user_id
    AND se.type = '${EVENT_TYPES.workItemTransitioned}'
  JOIN event_log.event e ON e.task_id = t.id AND e.user_id = t.user_id AND e.type = 'task.created'
  LEFT JOIN runtime.thread_state s ON s.thread_id::text = e.payload->>'threadId' AND s.user_id = t.user_id
  LEFT JOIN runtime.room r ON r.id::text = e.payload->>'threadId' AND r.user_id = t.user_id
  WHERE t.user_id = $1 AND t.owner_agent_id = $2 AND t.work_item_id = $3
    AND e.payload->>'threadId' IS NOT NULL
    AND s.archived_at IS NULL
    AND r.id IS NULL
    AND NOT EXISTS (SELECT 1 FROM event_log.event d
      WHERE d.user_id = t.user_id AND d.type = 'room.deleted'
        AND d.payload->>'room_id' = e.payload->>'threadId')
  ORDER BY t.id DESC LIMIT 1`;

export type WorkItemBudgetVerdict = 'allowed' | 'dropped';

export interface WorkItemWakeRequest {
  userId: string;
  itemId: string;
  recipientAgentId: string;
  sourceEventId: string;
  snapshot: WorkItemSnapshot;
}

export type WorkItemWakeBudget = (
  c: pg.PoolClient,
  request: WorkItemWakeRequest,
) => Promise<WorkItemBudgetVerdict>;

export type WorkItemSubscriberDeps = SubscriberDeps & { budget: WorkItemWakeBudget };

type WakeDeps = RoutingDeps & { budget: WorkItemWakeBudget };

interface Wake {
  row: EventRow;
  payload: WorkItemTransitionedPayload;
  recipientAgentId: string;
}

function skip(deps: RoutingDeps, event: string, row: EventRow, extra: object = {}): void {
  deps.logger.warn({ event, eventId: row.id, ...extra }, 'skipping work-item wake');
}

async function snapshotOf(deps: RoutingDeps, w: Wake): Promise<WorkItemSnapshot | undefined> {
  const found = await withUserContext(deps.pool, w.row.user_id, (c) =>
    c.query<{ snapshot: unknown }>(SELECT_SNAPSHOT, [w.payload.itemId, w.recipientAgentId]),
  );
  const parsed = workItemSnapshotSchema.safeParse(found.rows[0]?.snapshot);
  return parsed.success ? parsed.data : undefined;
}

async function hasOpenWake(deps: RoutingDeps, w: Wake): Promise<boolean> {
  const { row, payload, recipientAgentId } = w;
  const res = await withUserContext(deps.pool, row.user_id, (c) =>
    c.query(SELECT_OPEN_WAKE, [row.user_id, recipientAgentId, payload.itemId, row.id]),
  );
  return res.rows.length > 0;
}

const budgetRequest = (w: Wake, snapshot: WorkItemSnapshot): WorkItemWakeRequest => ({
  userId: w.row.user_id,
  itemId: w.payload.itemId,
  recipientAgentId: w.recipientAgentId,
  sourceEventId: w.row.id,
  snapshot,
});

async function budgetAllows(deps: WakeDeps, w: Wake, snapshot: WorkItemSnapshot): Promise<boolean> {
  const verdict = await withUserContext(deps.pool, w.row.user_id, (c) =>
    deps.budget(c, budgetRequest(w, snapshot)),
  );
  return verdict === 'allowed';
}

const admitted =
  (deps: WakeDeps, w: Wake, snapshot: WorkItemSnapshot) =>
  async (c: pg.PoolClient): Promise<boolean> =>
    (await deps.budget(c, budgetRequest(w, snapshot))) === 'allowed';

function frameInput(
  w: Wake,
  snapshot: WorkItemSnapshot,
  actorHandle: string | undefined,
  handles: Record<string, string>,
): WorkItemFrameInput {
  const { payload } = w;
  return {
    ...{ snapshot, from: payload.from, to: payload.to, actorAgentId: payload.actorAgentId },
    ...(actorHandle === undefined ? {} : { actorHandle }),
    handles,
    taint: payload.taint,
  };
}

function taintOf(input: WorkItemFrameInput): string[] {
  if (!workItemWakeTainted(input)) return [];
  const labels = input.taint ?? [];
  return labels.length > 0 ? [...labels] : [WORK_ITEM_TAINT_LABEL];
}

const guardText = (w: Wake): string =>
  `work_item:${w.payload.itemId}:rev:${String(w.payload.rev)}:${w.payload.to}`;

async function actorVersionOf(deps: RoutingDeps, w: Wake): Promise<string> {
  const res = await withUserContext(deps.pool, w.row.user_id, (c) =>
    c.query<{ definition_version: number | null }>(SELECT_ACTOR_VERSION, [w.payload.actorTaskId]),
  );
  const version = res.rows[0]?.definition_version;
  return version === null || version === undefined ? '' : String(version);
}

function proposeWake(
  deps: RoutingDeps,
  w: Wake,
  text: string,
  taint: string[],
  definitionVersion: string,
): Promise<WakeVerdict> {
  const { row, payload, recipientAgentId } = w;
  return guardAgentWakeClosed(
    deps.guard,
    {
      ...{
        userId: row.user_id,
        senderAgentId: payload.actorAgentId,
        senderTaskId: payload.actorTaskId,
      },
      ...{ requestId: deriveRequestId(row.id, recipientAgentId), recipientId: recipientAgentId },
      ...{ definitionVersion, taint, text },
    },
    deps.logger,
    alertsOf(deps),
  );
}

type WorkItemHoldReason =
  'guard_unavailable' | 'no_active_version' | 'wake_coalesced' | 'recipient_opted_out';

async function holdWake(
  deps: RoutingDeps,
  w: Wake,
  verdict: {
    reason: WakeHoldReason | WorkItemHoldReason;
    outcome?: ActionOutcome | undefined;
  },
): Promise<void> {
  const { payload, row } = w;
  const approvalId = verdict.reason === 'taint_held' ? verdict.outcome?.approvalId : undefined;
  const dropped: AgentMessageDroppedPayload = {
    ...{ reason: verdict.reason, stage: 'delivery', userId: row.user_id, messageId: row.id },
    ...{ senderAgentId: payload.actorAgentId, recipientAgentId: w.recipientAgentId },
    ...{ senderTaskId: payload.actorTaskId, hop: 0, limit: 0 },
    ...(payload.threadId === undefined ? {} : { threadId: payload.threadId }),
    ...(approvalId ? { approvalId } : {}),
    workItemId: payload.itemId,
  };
  await recordWakeHeld(deps, dropped);
  await recordRuntimeFact(deps, w, verdict.reason);
}

export async function abandonWorkItemTransition(deps: RoutingDeps, row: EventRow): Promise<void> {
  const parsed = workItemTransitionedPayloadSchema.safeParse(row.payload);
  if (!parsed.success || parsed.data.userId !== row.user_id) return;
  for (const recipientAgentId of recipientsOf(parsed.data)) {
    const w = { row, payload: parsed.data, recipientAgentId };
    if (await alreadyWoken(deps, row, recipientAgentId)) continue;
    await holdWake(deps, w, { reason: 'guard_unavailable' });
  }
}

async function existingItemThread(deps: RoutingDeps, w: Wake): Promise<string | undefined> {
  const res = await withUserContext(deps.pool, w.row.user_id, (c) =>
    c.query<{ thread_id: string | null }>(SELECT_ITEM_THREAD, [
      w.row.user_id,
      w.recipientAgentId,
      w.payload.itemId,
    ]),
  );
  const id = res.rows[0]?.thread_id;
  return typeof id === 'string' && id !== '' ? id : undefined;
}

async function threadOf(
  deps: RoutingDeps,
  w: Wake,
): Promise<{ id: string; fresh: boolean; isRoom: boolean }> {
  const origin = w.payload.threadId;
  if (origin !== undefined) {
    const room = await withUserContext(deps.pool, w.row.user_id, (c) =>
      ownerRoom(c, origin, w.recipientAgentId),
    );
    if (room !== null) return { id: room, fresh: false, isRoom: true };
  }
  const existing = await existingItemThread(deps, w);
  if (existing !== undefined) return { id: existing, fresh: false, isRoom: false };
  return { id: deps.newId(), fresh: true, isRoom: false };
}

const originLine = (origin: string | undefined): string =>
  origin === undefined
    ? ''
    : `\n\nThe item was created in another conversation (thread ${origin}).`;

async function handlesOf(
  deps: RoutingDeps,
  row: EventRow,
  snapshot: WorkItemSnapshot,
): Promise<Record<string, string>> {
  const found = await Promise.all(
    workItemAgentIds(snapshot).map(
      async (id) => [id, await senderHandleOf(deps, row, id)] as const,
    ),
  );
  const handles: Record<string, string> = {};
  for (const [id, handle] of found) if (handle !== undefined && handle !== '') handles[id] = handle;
  return handles;
}

async function wakeOne(deps: WakeDeps, w: Wake, snapshot: WorkItemSnapshot): Promise<void> {
  const { row, payload } = w;
  const handle = await senderHandleOf(deps, row, payload.actorAgentId);
  const input = frameInput(w, snapshot, handle, await handlesOf(deps, row, snapshot));
  const taint = taintOf(input);
  const text = guardText(w);
  const verdict = await proposeWake(deps, w, text, taint, await actorVersionOf(deps, w));
  if (!verdict.allowed) return holdWake(deps, w, verdict);
  const thread = await threadOf(deps, w);
  await wakeAgent(deps, {
    ...{
      via: 'work_item',
      row,
      senderAgentId: payload.actorAgentId,
      senderTaskId: payload.actorTaskId,
    },
    ...{ recipientAgentId: w.recipientAgentId, hop: 0, correlationId: null, threadId: thread.id },
    text: frameWorkItem(input) + (thread.fresh ? originLine(payload.threadId) : ''),
    taint,
    ...{ workItem: { id: snapshot.id, rev: snapshot.rev }, skipIfArchived: true },
    ...(thread.isRoom ? { omitUserTurn: true } : {}),
    admit: admitted(deps, w, snapshot),
  });
}

function heldByPause(deps: RoutingDeps, w: Wake): Promise<boolean> {
  const origin = w.payload.threadId;
  if (origin === undefined) return Promise.resolve(false);
  const wake = { userId: w.row.user_id, sourceEventId: w.row.id, agentId: w.recipientAgentId };
  return heldBeforeAsking(deps, wake, (c) => ownerRoom(c, origin, w.recipientAgentId));
}

async function wakeRecipient(
  deps: WakeDeps,
  w: Wake,
  opts?: { skipSuperseded?: boolean },
): Promise<void> {
  if (deps.replayHeld?.(w.row, w.recipientAgentId) === false) return;
  if (await alreadyWoken(deps, w.row, w.recipientAgentId)) return;
  const snapshot = await snapshotOf(deps, w);
  if (snapshot === undefined) return skip(deps, 'work_item_wake.no_snapshot', w.row);
  if (opts?.skipSuperseded === true && snapshot.rev > w.payload.rev) {
    return skip(deps, 'work_item_wake.superseded', w.row, { currentRev: snapshot.rev });
  }
  if (await recipientOptedOut(deps, w.row.user_id, w.recipientAgentId)) {
    return holdWake(deps, w, { reason: 'recipient_opted_out' });
  }
  if (await hasOpenWake(deps, w)) return holdWake(deps, w, { reason: 'wake_coalesced' });
  if (await heldByPause(deps, w)) return;
  if (!(await budgetAllows(deps, w, snapshot))) return recordRuntimeFact(deps, w, 'wake_limit');
  try {
    await wakeOne(deps, w, snapshot);
  } catch (error) {
    if (!(error instanceof MissingActiveVersionError)) throw error;
    await holdWake(deps, w, { reason: 'no_active_version' });
  }
}

export function recipientsOf(payload: WorkItemTransitionedPayload): string[] {
  return [...new Set(payload.recipientAgentIds)].filter((id) => id !== payload.actorAgentId);
}

export async function wakeApprovedWorkItem(
  deps: WakeDeps,
  row: EventRow,
  recipientAgentId: string,
): Promise<void> {
  const parsed = workItemTransitionedPayloadSchema.safeParse(row.payload);
  if (!parsed.success || parsed.data.userId !== row.user_id) return;
  if (!recipientsOf(parsed.data).includes(recipientAgentId)) return;
  await wakeRecipient(
    deps,
    { row, payload: parsed.data, recipientAgentId },
    { skipSuperseded: true },
  );
}

export async function handleWorkItemTransition(deps: WakeDeps, row: EventRow): Promise<boolean> {
  const parsed = workItemTransitionedPayloadSchema.safeParse(row.payload);
  if (!parsed.success || parsed.data.userId !== row.user_id) {
    skip(deps, 'work_item_wake.invalid', row);
    return true;
  }
  await forEachConcurrently(recipientsOf(parsed.data), (recipientAgentId) =>
    wakeRecipient(deps, { row, payload: parsed.data, recipientAgentId }),
  );
  return true;
}

export function createWorkItemSubscriber(deps: WorkItemSubscriberDeps): Subscriber {
  return createEventSubscriberFromNow(deps, {
    cursorName: WORK_ITEM_CURSOR_NAME,
    selectSql: SELECT_TRANSITIONS,
    types: [EVENT_TYPES.workItemTransitioned],
    skipHandledReplays: true,
    abandon: abandonWorkItemTransition,
    abandonMissingVersion: true,
    handle: (routing, row) => handleWorkItemTransition({ ...routing, budget: deps.budget }, row),
  });
}
