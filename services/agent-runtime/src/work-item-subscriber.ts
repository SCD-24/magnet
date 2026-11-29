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
import type { WakeVerdict } from './agent-wake.js';
import { alertsOf } from './guard-error.js';
import { loadRoom } from './room-routing.js';
import type { EventRow, RoutingDeps } from './routing.js';
import { createEventSubscriber, selectEventsSql } from './subscriber.js';
import type { Subscriber, SubscriberDeps } from './subscriber.js';
import { UNFINISHED_LIST } from './thread-turn.js';
import { frameWorkItem, workItemSnapshotSchema, workItemWakeTainted } from './work-item-frame.js';
import type { WorkItemFrameInput, WorkItemSnapshot } from './work-item-frame.js';

/** Default cursor name of the work-item wake router. */
export const WORK_ITEM_CURSOR_NAME = 'work-item-router';

/** The label a wake carries when the item is tainted but the acting round named none (the Guard's only label). */
export const WORK_ITEM_TAINT_LABEL = 'web';

// The source is pinned as well as the type and trust: only the work-item functions append this
// event as agent-runtime (0262), and a row from anywhere else must never wake an agent.
const SELECT_TRANSITIONS = selectEventsSql(EVENT_TYPES.workItemTransitioned, 'system').replace(
  "AND trust = 'system'",
  "AND trust = 'system' AND source = 'agent-runtime'",
);

const SELECT_SNAPSHOT = 'SELECT runtime.work_item_snapshot($1, $2) AS snapshot';
const SELECT_ACTOR_VERSION = 'SELECT definition_version FROM runtime.task WHERE id = $1';

// A wake task is a task whose source event is a transition. The task that created the item is
// bound to it too (work_item_id, 0261), but its source event is a message, so the join leaves it out.
const SELECT_OPEN_WAKE = `SELECT 1 FROM runtime.task t
  JOIN event_log.event e ON e.id = t.source_event_id AND e.user_id = t.user_id
  WHERE t.user_id = $1 AND t.owner_agent_id = $2 AND t.work_item_id = $3
    AND t.status IN (${UNFINISHED_LIST}) AND e.type = '${EVENT_TYPES.workItemTransitioned}'
    AND t.source_event_id <> $4
  LIMIT 1`;

/** What the budget says about one more wake. `dropped` means the budget wrote its own record. */
export type WorkItemBudgetVerdict = 'allowed' | 'dropped';

/** The wake the budget is asked about. */
export interface WorkItemWakeRequest {
  userId: string;
  itemId: string;
  recipientAgentId: string;
  /** The work_item.transitioned event that would wake the recipient. */
  sourceEventId: string;
  /** The snapshot the recipient would be shown: owner and origin of the item for a notice. */
  snapshot: WorkItemSnapshot;
}

/**
 * The per-item and per-recipient wake budget (ADR 0003). It runs on the user's transaction, counts
 * the wakes inside the window and, when it refuses, records the once-per-window notice itself.
 */
export type WorkItemWakeBudget = (
  c: pg.PoolClient,
  request: WorkItemWakeRequest,
) => Promise<WorkItemBudgetVerdict>;

/** Dependencies of the work-item subscriber. */
export type WorkItemSubscriberDeps = SubscriberDeps & { budget: WorkItemWakeBudget };

type WakeDeps = RoutingDeps & { budget: WorkItemWakeBudget };

/** Who is woken and by what, for one recipient of one transition. */
interface Wake {
  row: EventRow;
  payload: WorkItemTransitionedPayload;
  recipientAgentId: string;
}

function skip(deps: RoutingDeps, event: string, row: EventRow, extra: object = {}): void {
  deps.logger.warn({ event, eventId: row.id, ...extra }, 'skipping work-item wake');
}

/** The recipient's view of the item; undefined when the item is gone or the agent is no party. */
async function snapshotOf(deps: RoutingDeps, w: Wake): Promise<WorkItemSnapshot | undefined> {
  const found = await withUserContext(deps.pool, w.row.user_id, (c) =>
    c.query<{ snapshot: unknown }>(SELECT_SNAPSHOT, [w.payload.itemId, w.recipientAgentId]),
  );
  const parsed = workItemSnapshotSchema.safeParse(found.rows[0]?.snapshot);
  return parsed.success ? parsed.data : undefined;
}

/** Whether the recipient already has an unfinished wake task for the item (another event's). */
async function hasOpenWake(deps: RoutingDeps, w: Wake): Promise<boolean> {
  const { row, payload, recipientAgentId } = w;
  const res = await withUserContext(deps.pool, row.user_id, (c) =>
    c.query(SELECT_OPEN_WAKE, [row.user_id, recipientAgentId, payload.itemId, row.id]),
  );
  return res.rows.length > 0;
}

async function budgetAllows(deps: WakeDeps, w: Wake, snapshot: WorkItemSnapshot): Promise<boolean> {
  const verdict = await withUserContext(deps.pool, w.row.user_id, (c) =>
    deps.budget(c, {
      userId: w.row.user_id,
      itemId: w.payload.itemId,
      recipientAgentId: w.recipientAgentId,
      sourceEventId: w.row.id,
      snapshot,
    }),
  );
  return verdict === 'allowed';
}

/** What the frame needs: the snapshot, the transition (already checked against the state schema) and the actor. */
function frameInput(w: Wake, snapshot: WorkItemSnapshot, actorHandle?: string): WorkItemFrameInput {
  const { payload } = w;
  return {
    ...{ snapshot, from: payload.from, to: payload.to, actorAgentId: payload.actorAgentId },
    ...(actorHandle === undefined ? {} : { actorHandle }),
    taint: payload.taint,
  };
}

/** The taint the woken task carries: the acting round's labels, or the Guard's label when only the item is tainted. */
function taintOf(input: WorkItemFrameInput): string[] {
  if (!workItemWakeTainted(input)) return [];
  const labels = input.taint ?? [];
  return labels.length > 0 ? [...labels] : [WORK_ITEM_TAINT_LABEL];
}

/** The wake's text for the Guard: ids only and stable across retries, so one request id has one decision. */
const guardText = (w: Wake, snapshot: WorkItemSnapshot): string =>
  `work_item:${w.payload.itemId}:rev:${String(snapshot.rev)}:${w.payload.to}`;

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

/** Record a wake the Guard did not clear: nobody is woken and the state the agent set is kept. */
async function holdWake(
  deps: RoutingDeps,
  w: Wake,
  verdict: Extract<WakeVerdict, { allowed: false }>,
): Promise<void> {
  const { payload, row } = w;
  const approvalId = verdict.reason === 'taint_held' ? verdict.outcome?.approvalId : undefined;
  const dropped: AgentMessageDroppedPayload = {
    ...{ reason: verdict.reason, stage: 'delivery', userId: row.user_id, messageId: row.id },
    ...{ senderAgentId: payload.actorAgentId, recipientAgentId: w.recipientAgentId },
    ...{ senderTaskId: payload.actorTaskId, hop: 0, limit: 0 },
    ...(payload.threadId === undefined ? {} : { threadId: payload.threadId }),
    ...(approvalId ? { approvalId } : {}),
  };
  await recordWakeHeld(deps, dropped);
}

/**
 * The thread the woken task runs in: the item's origin thread when it is a room, otherwise a fresh
 * one (a second agent is not put into a user's one-to-one chat, ADR 0003, "Origin and the thread").
 */
async function threadOf(deps: RoutingDeps, w: Wake): Promise<{ id: string; fresh: boolean }> {
  const origin = w.payload.threadId;
  if (origin !== undefined && (await loadRoom(deps, w.row.user_id, origin)) !== undefined) {
    return { id: origin, fresh: false };
  }
  return { id: deps.newId(), fresh: true };
}

/** One line naming where a non-room item came from; ids only. */
const originLine = (origin: string | undefined): string =>
  origin === undefined
    ? ''
    : `\n\nThe item was created in another conversation (thread ${origin}).`;

async function wakeOne(deps: WakeDeps, w: Wake, snapshot: WorkItemSnapshot): Promise<void> {
  const { row, payload } = w;
  const handle = await senderHandleOf(deps, row, payload.actorAgentId);
  const input = frameInput(w, snapshot, handle);
  const taint = taintOf(input);
  const text = guardText(w, snapshot);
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
    workItem: { id: snapshot.id, rev: snapshot.rev },
  });
}

/** Wake one recipient, or record (never retry) why not. */
async function wakeRecipient(deps: WakeDeps, w: Wake): Promise<void> {
  if (await alreadyWoken(deps, w.row, w.recipientAgentId)) return;
  const snapshot = await snapshotOf(deps, w);
  if (snapshot === undefined) return skip(deps, 'work_item_wake.no_snapshot', w.row);
  // The running task read the item at its own wake; a second wake of the same item is redundant.
  if (await hasOpenWake(deps, w)) return skip(deps, 'work_item_wake.coalesced', w.row);
  if (!(await budgetAllows(deps, w, snapshot))) return;
  await wakeOne(deps, w, snapshot);
}

/** The agents to wake: the event's recipients, each once, never the actor. */
export function recipientsOf(payload: WorkItemTransitionedPayload): string[] {
  return [...new Set(payload.recipientAgentIds)].filter((id) => id !== payload.actorAgentId);
}

/**
 * Handle one work_item.transitioned event: wake each recipient the change addresses. The payload
 * is parsed with the strict schema, so a `from` or `to` outside the state enum, an unknown key or
 * another tenant's user id skips the event whole (nothing is woken).
 * @param deps - routing dependencies and the wake budget.
 * @param row - the event.
 * @returns true: every recipient was decided, so a replay of the event could do nothing more.
 */
export async function handleWorkItemTransition(deps: WakeDeps, row: EventRow): Promise<boolean> {
  const parsed = workItemTransitionedPayloadSchema.safeParse(row.payload);
  if (!parsed.success || parsed.data.userId !== row.user_id) {
    skip(deps, 'work_item_wake.invalid', row);
    return true;
  }
  for (const recipientAgentId of recipientsOf(parsed.data)) {
    await wakeRecipient(deps, { row, payload: parsed.data, recipientAgentId });
  }
  return true;
}

/**
 * Create the work-item subscriber: LISTEN event_log, and for each work_item.transitioned event
 * wake the agents the change addresses (ADR 0003). Not registered in runtime.ts until the budget
 * and its notice are wired.
 * @param deps - subscriber dependencies and the wake budget.
 * @returns start/stop/drain controls.
 */
export function createWorkItemSubscriber(deps: WorkItemSubscriberDeps): Subscriber {
  return createEventSubscriber(deps, {
    cursorName: WORK_ITEM_CURSOR_NAME,
    selectSql: SELECT_TRANSITIONS,
    types: [EVENT_TYPES.workItemTransitioned],
    skipHandledReplays: true,
    handle: (routing, row) => handleWorkItemTransition({ ...routing, budget: deps.budget }, row),
  });
}
