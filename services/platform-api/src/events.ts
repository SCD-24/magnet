import type { AgentMessageItem } from '@magnet/api-contract';
import { withUserContext } from '@magnet/db';
import type pg from 'pg';

/** Event type of an agent-to-agent message; its text lives only in runtime.agent_message. */
const AGENT_MESSAGE_EVENT = 'agent.message';

/** Event type of a refused or dropped agent message; its payload carries ids and counts only. */
const AGENT_MESSAGE_DROPPED_EVENT = 'agent.message.dropped';

/** Event type of a lesson the brain served to a task; shown as a marker in the task's thread. */
const LESSON_SERVED_EVENT = 'brain.lesson_served';

/** Event type of a wake abandoned for good (e.g. an agent with no active version); shown in the thread. */
const WAKE_ABANDONED_EVENT = 'agent_wake.event_abandoned';

/**
 * Event type of a policy-guard decision. Its payload has no threadId, so history returns only a
 * judge-stage block, found through the thread of its task's task.created event.
 */
const POLICY_DECISION_EVENT = 'policy.decision';

/** runtime.agent_message.kind of a delegation row, shown in its sender's (parent) thread. */
const DELEGATION_KIND = 'delegation';

/**
 * Event types that carry their task's sub-agent count: the ones that open or close a task in a
 * chat. A client lists a task's sub-agents only when one of these says the task has any, so a
 * chat whose tasks never spawned costs no request.
 * The count is a sub-select of the same query, by the task's indexed ids (IN, not COALESCE: with
 * COALESCE the planner scanned the whole table instead of using the indexes).
 */
const SUB_AGENT_COUNT_EVENTS = `'task.created','task.completed','task.failed','task.cancelled','agent.reply'`;

/** One event_log.event row as exposed to clients. */
export interface EventRow {
  id: string;
  agent_id: string | null;
  task_id: string | null;
  type: string;
  payload: unknown;
  occurred_at: Date;
  source: string;
  trust: string;
  /** Sub-agents of the event's task when it was read; absent when none (or not a task event). */
  sub_agents?: number;
}

/** What a thread history page or a stream frame carries: a plain event or an agent message. */
export type ThreadItem = EventRow | AgentMessageItem;

/** An event row joined with its runtime.agent_message envelope and text (all null if none visible). */
interface JoinedRow extends EventRow {
  m_id: string | null;
  m_thread_id: string | null;
  m_sender_agent_id: string | null;
  m_recipient_agent_id: string | null;
  m_correlation_id: string | null;
  m_hop: number | null;
  m_room_id: string | null;
  m_text: string | null;
  m_created_at: Date | null;
  m_sender_thread_id: string | null;
  m_kind: string | null;
  m_in_reply_to: string | null;
  sub_agent_count?: number | null;
}

const JOINED_SELECT = `SELECT e.id, e.agent_id, e.task_id, e.type, e.payload, e.occurred_at, e.source,
    e.trust, m.id AS m_id, m.thread_id AS m_thread_id, m.sender_agent_id AS m_sender_agent_id,
    m.recipient_agent_id AS m_recipient_agent_id, m.correlation_id AS m_correlation_id,
    m.hop AS m_hop, m.room_id AS m_room_id, m.text AS m_text, m.created_at AS m_created_at,
    e.payload->>'senderThreadId' AS m_sender_thread_id, m.kind AS m_kind,
    m.in_reply_to AS m_in_reply_to,
    CASE WHEN e.type IN (${SUB_AGENT_COUNT_EVENTS}) THEN (
      SELECT count(*)::int FROM runtime.sub_agent s
      WHERE s.root_task_id IN (e.task_id, e.payload->>'taskId')
        OR s.parent_task_id IN (e.task_id, e.payload->>'taskId')) END AS sub_agent_count
  FROM event_log.event e
  LEFT JOIN runtime.agent_message m ON m.event_id = e.id`;

function toEventRow(r: JoinedRow): EventRow {
  const { id, agent_id, task_id, type, payload, occurred_at, source, trust } = r;
  const counted = r.sub_agent_count ? { sub_agents: r.sub_agent_count } : {};
  return { id, agent_id, task_id, type, payload, occurred_at, source, trust, ...counted };
}

/** The kind key of an agent message item; absent for an ordinary message (absent means 'message'). */
function kindField(kind: string | null | undefined): Pick<AgentMessageItem, 'kind'> {
  if (kind == null || kind === 'message') return {};
  return { kind: kind as NonNullable<AgentMessageItem['kind']> };
}

/** The agent message of a joined row, or undefined when its message row is not visible. */
function toAgentMessageItem(r: JoinedRow): AgentMessageItem | undefined {
  const { m_id, m_thread_id, m_sender_agent_id, m_recipient_agent_id } = r;
  const { m_correlation_id, m_hop, m_text, m_created_at } = r;
  if (m_id === null || m_thread_id === null || m_text === null || m_created_at === null) {
    return undefined;
  }
  if (m_sender_agent_id === null || m_recipient_agent_id === null) return undefined;
  if (m_correlation_id === null || m_hop === null) return undefined;
  return {
    type: 'agent_message',
    id: r.id,
    thread_id: m_thread_id,
    sender_agent_id: m_sender_agent_id,
    recipient_agent_id: m_recipient_agent_id,
    correlation_id: m_correlation_id,
    hop: m_hop,
    ...(r.m_room_id === null ? {} : { room_id: r.m_room_id }),
    ...(r.m_sender_thread_id === null ? {} : { sender_thread_id: r.m_sender_thread_id }),
    ...kindField(r.m_kind),
    ...(r.m_in_reply_to == null ? {} : { in_reply_to: r.m_in_reply_to }),
    text: m_text,
    created_at: m_created_at.toISOString(),
  };
}

/**
 * Turn a joined row into a thread item. An agent.message event becomes an AgentMessageItem, or
 * undefined when its message row is not visible: the raw event is never exposed, because the
 * client contract for agent messages always carries the text.
 */
function toThreadItem(r: JoinedRow): ThreadItem | undefined {
  return r.type === AGENT_MESSAGE_EVENT ? toAgentMessageItem(r) : toEventRow(r);
}

/**
 * Fetch one event by id under the user's RLS context, as the item clients receive: an
 * agent.message event is returned as an AgentMessageItem carrying its text.
 * @param pool - connection pool.
 * @param userId - tenant ULID.
 * @param id - event ULID.
 * @returns the item, or undefined when invisible/absent (or an agent.message without a visible message).
 */
export async function fetchEvent(
  pool: pg.Pool,
  userId: string,
  id: string,
): Promise<ThreadItem | undefined> {
  const sql = `${JOINED_SELECT} WHERE e.id = $1`;
  const res = await withUserContext(pool, userId, (c) => c.query<JoinedRow>(sql, [id]));
  const row = res.rows[0];
  return row === undefined ? undefined : toThreadItem(row);
}

/** Result of {@link listEventsAfter}. */
export interface EventsAfter {
  /** Visible items in event-id order (at most `limit` events' worth). */
  items: ThreadItem[];
  /** True when more than `limit` events follow the cursor; `items` is then empty. */
  truncated: boolean;
}

/**
 * List every event after an exclusive id cursor in event-id order, under the user's RLS context,
 * as the items clients receive (see {@link fetchEvent}). Used to replay what a reconnecting stream
 * client missed. When more than `limit` events follow the cursor nothing is returned but
 * `truncated`, since the caller cannot replay the gap.
 * @param pool - connection pool.
 * @param userId - tenant ULID.
 * @param after - exclusive event-id cursor.
 * @param limit - maximum number of events to replay.
 */
export async function listEventsAfter(
  pool: pg.Pool,
  userId: string,
  after: string,
  limit: number,
): Promise<EventsAfter> {
  const sql = `${JOINED_SELECT} WHERE e.id > $1 ORDER BY e.id LIMIT $2`;
  const res = await withUserContext(pool, userId, (c) =>
    c.query<JoinedRow>(sql, [after, limit + 1]),
  );
  if (res.rows.length > limit) return { items: [], truncated: true };
  return { items: res.rows.flatMap((r) => toThreadItem(r) ?? []), truncated: false };
}

const THREAD_EVENTS_SQL = `${JOINED_SELECT}
  WHERE (
      (e.payload->>'threadId' = $1 AND (
        e.type IN ('message.received','agent.reply','${AGENT_MESSAGE_DROPPED_EVENT}',
          '${LESSON_SERVED_EVENT}','${WAKE_ABANDONED_EVENT}')
        OR e.type LIKE 'task.%'
        OR (e.type = '${AGENT_MESSAGE_EVENT}' AND m.id IS NOT NULL AND m.thread_id = $1)
      ))
      OR (e.type = '${AGENT_MESSAGE_EVENT}' AND m.id IS NOT NULL
        AND m.kind = '${DELEGATION_KIND}' AND e.payload->>'senderThreadId' = $1)
      OR (e.type = '${POLICY_DECISION_EVENT}' AND e.payload->>'outcome' = 'block'
        AND e.payload->>'stage' = 'judge' AND e.task_id IN (SELECT t.task_id FROM event_log.event t
          WHERE t.type = 'task.created' AND t.payload->>'threadId' = $1))
      OR (e.type LIKE 'room.%' AND (e.payload->>'roomId' = $1 OR e.payload->>'room_id' = $1))
    )
    AND ($2::text IS NULL OR e.id > $2)
  ORDER BY e.id LIMIT $3`;

/**
 * List a thread's message, task, lesson-served, judge-block and agent-message items in event-id order, under
 * the user's RLS context. An agent.message event is returned as an AgentMessageItem (with its text) and only
 * when its runtime.agent_message row is visible (a delegation row also appears in the thread named
 * by its payload senderThreadId, the delegating parent's thread); its id is the event id, so the cursor pages
 * across all item kinds.
 * @param pool - connection pool.
 * @param userId - tenant ULID.
 * @param threadId - thread ULID.
 * @param after - exclusive id cursor, or null.
 * @param limit - page size.
 */
export async function listThreadEvents(
  pool: pg.Pool,
  userId: string,
  threadId: string,
  after: string | null,
  limit: number,
): Promise<ThreadItem[]> {
  const res = await withUserContext(pool, userId, (c) =>
    c.query<JoinedRow>(THREAD_EVENTS_SQL, [threadId, after, limit]),
  );
  return res.rows.flatMap((r) => toThreadItem(r) ?? []);
}
