import { latestAgentThread } from '@magnet/db';
import {
  AGENT_REPLY_VIA_WORK_ITEM_NOTICE,
  EVENT_TYPES,
  workItemNoticeReplyPayloadSchema,
} from '@magnet/runtime-contracts';
import type {
  WorkItemNotice,
  WorkItemNoticeReplyPayload,
  WorkItemNoticeScope,
  WorkItemWakeLimits,
} from '@magnet/runtime-contracts';
import type pg from 'pg';
import { ulid } from 'ulid';
import type { WorkItemWakeCounts } from './work-item-budget.js';
import { windowStartId } from './work-item-budget.js';

const EVENT_SOURCE = 'agent-runtime';
const EVENT_TRUST = 'system';

const LOCK_NOTICE = 'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))';
/** One probe of work_item_notice_key_idx (migration 0265): a notice with this key in the window. */
const SELECT_NOTICE = `SELECT 1 FROM event_log.event
  WHERE user_id = $1 AND type = 'agent.reply' AND payload->>'via' = $2
    AND (payload->'notice')->>'noticeKey' = $3 AND id > $4
  LIMIT 1`;
const SELECT_MEMBERSHIP = `SELECT 1 FROM runtime.room_member m
  JOIN runtime.room r ON r.id = m.room_id
  WHERE m.room_id = $1 AND m.agent_id = $2 AND r.archived_at IS NULL`;
const INSERT_EVENT = `INSERT INTO event_log.event
  (id, agent_id, task_id, type, payload, occurred_at, user_id, source, trust)
  VALUES ($1, $2, NULL, $3, $4, now(), $5, $6, $7)`;

/** The budget stop a notice reports, and where it goes. */
export interface WorkItemNoticeRequest {
  userId: string;
  itemId: string;
  /** The item's owner: the notice is a message from this agent, in its chat. */
  ownerAgentId: string;
  /** The room the item was created in, from the snapshot's origin_room_id; null for a 1:1 origin. */
  originRoomId: string | null;
  /** Which cap stopped the wake. */
  scope: WorkItemNoticeScope;
  /** The agent whose wake was dropped; names the notice of a recipient cap. */
  recipientAgentId: string;
  /** The counts the decision read. */
  counts: WorkItemWakeCounts;
}

/** The dependencies of the notice writer. */
export interface WorkItemNoticeDeps {
  limits: WorkItemWakeLimits;
  /** Mints event ids and, when the owner has no 1:1 thread yet, the id of a new thread. */
  newId?: () => string;
  /** The current time in milliseconds. */
  now?: () => number;
}

/**
 * What names a notice: the item and the scope, and the recipient for a recipient cap (each
 * recipient has its own count, so each gets its own notice).
 * @param request - the stop the notice reports.
 */
export function workItemNoticeKey(
  request: Pick<WorkItemNoticeRequest, 'itemId' | 'scope' | 'recipientAgentId'>,
): string {
  return request.scope === 'item'
    ? `${request.itemId}:item`
    : `${request.itemId}:recipient:${request.recipientAgentId}`;
}

/**
 * The notice text: a fixed template, ids and counts only. It holds nothing an agent wrote (no
 * title, note or ref), because the owner agent reads this thread as its own turns.
 * @param notice - the notice's ids, scope and counts.
 */
export function workItemNoticeText(notice: WorkItemNotice): string {
  const { counts } = notice;
  const window = `${counts.windowHours} hours`;
  const kept = 'The states agents set are kept, and approving a held wake does not wake the agent.';
  if (notice.scope === 'item') {
    return (
      `Work item ${notice.itemId} reached its wake limit: ${counts.item} of ${counts.itemLimit} ` +
      `wakes in the last ${window}. Further changes to it do not wake anyone until the window ` +
      `rolls. ${kept}`
    );
  }
  return (
    `An agent on work item ${notice.itemId} reached its wake limit: ${counts.recipient} of ` +
    `${counts.recipientLimit} work-item wakes in the last ${window}. Further changes do not ` +
    `wake it until the window rolls. ${kept}`
  );
}

/**
 * The room when it exists, is not archived and the agent is a member of it; null otherwise (and
 * for a null room). The notice uses it for the owner, the wake for the recipient, so both put an
 * agent only into a room it is in.
 * @param c - client inside the user's context transaction.
 * @param roomId - the item's origin room, or null.
 * @param ownerAgentId - the agent that would be placed in the room.
 */
export async function ownerRoom(
  c: pg.PoolClient,
  roomId: string | null,
  ownerAgentId: string,
): Promise<string | null> {
  if (roomId === null) return null;
  const member = await c.query(SELECT_MEMBERSHIP, [roomId, ownerAgentId]);
  return member.rows.length === 0 ? null : roomId;
}

/**
 * The thread the notice is written in: the item's origin room while the owner is still a member of
 * it, otherwise the owner's latest 1:1 thread, otherwise a new thread id (listAgentThreads finds a
 * thread that holds only a notice).
 * @param c - client inside the user's context transaction.
 * @param request - the stop the notice reports.
 * @param newId - mints a thread id.
 */
export async function workItemNoticeThread(
  c: pg.PoolClient,
  request: Pick<WorkItemNoticeRequest, 'userId' | 'ownerAgentId' | 'originRoomId'>,
  newId: () => string,
): Promise<string> {
  const room = await ownerRoom(c, request.originRoomId, request.ownerAgentId);
  if (room !== null) return room;
  return (await latestAgentThread(c, request.userId, request.ownerAgentId)) ?? newId();
}

/** The notice object for one stop: ids, the scope and the counts against the caps. */
function noticeOf(
  request: WorkItemNoticeRequest,
  noticeKey: string,
  limits: WorkItemWakeLimits,
): WorkItemNotice {
  return {
    itemId: request.itemId,
    scope: request.scope,
    noticeKey,
    counts: {
      item: request.counts.item,
      itemLimit: limits.maxWakesPerItem,
      recipient: request.counts.recipient,
      recipientLimit: limits.maxWakesPerRecipient,
      windowHours: limits.wakeWindowHours,
    },
  };
}

/** Whether a notice with this key was written inside the window (one probe of the partial index). */
async function noticeInWindow(
  c: pg.PoolClient,
  userId: string,
  noticeKey: string,
  since: string,
): Promise<boolean> {
  const seen = await c.query(SELECT_NOTICE, [
    userId,
    AGENT_REPLY_VIA_WORK_ITEM_NOTICE,
    noticeKey,
    since,
  ]);
  return seen.rows.length > 0;
}

/**
 * Write the budget notice for one stop, once per window per notice key. Under an advisory lock on
 * the key it looks for a notice with that key written inside the window and writes none when there
 * is one, so a replay or a second dropped wake stays quiet until the window rolls.
 * @param c - client inside the user's context transaction (withUserContext).
 * @param request - the stop to report.
 * @param deps - the caps, id factory and clock.
 * @returns the payload written, or undefined when this window already has the notice.
 */
export async function writeWorkItemNotice(
  c: pg.PoolClient,
  request: WorkItemNoticeRequest,
  deps: WorkItemNoticeDeps,
): Promise<WorkItemNoticeReplyPayload | undefined> {
  const newId = deps.newId ?? ulid;
  const noticeKey = workItemNoticeKey(request);
  await c.query(LOCK_NOTICE, [`work_item_notice:${request.userId}:${noticeKey}`]);
  const since = windowStartId((deps.now ?? Date.now)(), deps.limits.wakeWindowHours);
  if (await noticeInWindow(c, request.userId, noticeKey, since)) return undefined;
  const notice = noticeOf(request, noticeKey, deps.limits);
  const payload = workItemNoticeReplyPayloadSchema.parse({
    threadId: await workItemNoticeThread(c, request, newId),
    agentId: request.ownerAgentId,
    text: workItemNoticeText(notice),
    via: AGENT_REPLY_VIA_WORK_ITEM_NOTICE,
    notice,
  });
  const row = [newId(), request.ownerAgentId, EVENT_TYPES.agentReply, JSON.stringify(payload)];
  await c.query(INSERT_EVENT, [...row, request.userId, EVENT_SOURCE, EVENT_TRUST]);
  return payload;
}
