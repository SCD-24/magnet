import type { AgentMessageItem } from '@magnet/api-contract';
import { withUserContext } from '@magnet/db';
import type pg from 'pg';
import { QUESTION_TYPES_SQL } from './questions.js';
import { taskCreatedOf } from './task-created.js';

const AGENT_MESSAGE_EVENT = 'agent.message';

const AGENT_MESSAGE_DROPPED_EVENT = 'agent.message.dropped';

const LESSON_SERVED_EVENT = 'brain.lesson_served';

const WAKE_ABANDONED_EVENT = 'agent_wake.event_abandoned';

const THREAD_COMPACTED_EVENT = 'thread.compacted';
const THREAD_COMPUTER_RESTARTED_EVENT = 'thread.computer_restarted';

const POLICY_DECISION_EVENT = 'policy.decision';

const DELEGATION_KIND = 'delegation';

const SUB_AGENT_COUNT_EVENTS = `'task.created','task.completed','task.failed','task.cancelled','agent.reply'`;

export interface EventRow {
  id: string;
  agent_id: string | null;
  task_id: string | null;
  type: string;
  payload: unknown;
  occurred_at: Date;
  source: string;
  trust: string;
  sub_agents?: number;
}

export type ThreadItem = EventRow | AgentMessageItem;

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

function kindField(kind: string | null | undefined): Pick<AgentMessageItem, 'kind'> {
  if (kind == null || kind === 'message') return {};
  return { kind: kind as NonNullable<AgentMessageItem['kind']> };
}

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

function toThreadItem(r: JoinedRow): ThreadItem | undefined {
  return r.type === AGENT_MESSAGE_EVENT ? toAgentMessageItem(r) : toEventRow(r);
}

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

export interface EventsAfter {
  items: ThreadItem[];
  truncated: boolean;
}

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

const VISIBLE_AGENT_MESSAGE = `(e.type = '${AGENT_MESSAGE_EVENT}' AND m.id IS NOT NULL AND (
        (e.payload->>'threadId' = $1 AND m.thread_id = $1)
        OR (m.kind = '${DELEGATION_KIND}' AND e.payload->>'senderThreadId' = $1)))`;

const THREAD_EVENTS_SQL = `${JOINED_SELECT}
  WHERE (
      (e.payload->>'threadId' = $1 AND (
        e.type IN ('message.received','agent.reply','${AGENT_MESSAGE_DROPPED_EVENT}',
          '${LESSON_SERVED_EVENT}','${WAKE_ABANDONED_EVENT}','${THREAD_COMPACTED_EVENT}',
          '${THREAD_COMPUTER_RESTARTED_EVENT}')
        OR e.type LIKE 'task.%'
      ))
      OR (e.type IN ${QUESTION_TYPES_SQL} AND e.payload->>'threadId' = $1)
      OR ${VISIBLE_AGENT_MESSAGE}
      OR (e.type = '${POLICY_DECISION_EVENT}' AND e.payload->>'outcome' = 'block'
        AND e.payload->>'stage' = 'judge' AND e.task_id IN (SELECT t.task_id FROM event_log.event t
          WHERE t.type = 'task.created' AND t.payload->>'threadId' = $1))
      OR (e.type LIKE 'room.%' AND (e.payload->>'roomId' = $1 OR e.payload->>'room_id' = $1))
    )
    AND ($2::text IS NULL OR e.id > $2)
  ORDER BY e.id LIMIT $3`;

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

const MAX_PAGE_EVENTS = 500;

const TASK_END_EVENTS = new Set(['task.completed', 'task.failed', 'task.cancelled']);

const MESSAGE_ANCHOR_EVENTS = new Set(['message.received', 'agent.reply', AGENT_MESSAGE_EVENT]);

const THREAD_EVENT_IDS_SQL = 'SELECT id FROM event_log.thread_event_ids($1, $2, $3)';
const THREAD_OPEN_TASK_IDS_SQL = 'SELECT id FROM event_log.thread_open_task_ids($1, $2, $3)';

const THREAD_ROWS_BY_ID_SQL = `${JOINED_SELECT}
  WHERE e.id = ANY($2::text[])
    AND (e.type <> '${AGENT_MESSAGE_EVENT}' OR ${VISIBLE_AGENT_MESSAGE})
  ORDER BY e.id`;

export interface ThreadPage {
  events: ThreadItem[];
  prevBefore: string | null;
  openTasks?: EventRow[];
  endedTasks: EventRow[];
}

async function lookupIds(
  c: pg.PoolClient,
  sql: string,
  threadId: string,
  before: string | null,
): Promise<string[]> {
  const res = await c.query<{ id: string }>(sql, [threadId, before, MAX_PAGE_EVENTS]);
  return res.rows.map((r) => r.id);
}

async function readThreadRows(
  c: pg.PoolClient,
  threadId: string,
  ids: string[],
): Promise<JoinedRow[]> {
  if (ids.length === 0) return [];
  return (await c.query<JoinedRow>(THREAD_ROWS_BY_ID_SQL, [threadId, ids])).rows;
}

async function readEndedTasks(
  c: pg.PoolClient,
  threadId: string,
  rows: JoinedRow[],
  start: string,
): Promise<EventRow[]> {
  const ended = rows.filter((r) => TASK_END_EVENTS.has(r.type)).flatMap((r) => r.task_id ?? []);
  const created = await taskCreatedOf(c, ended);
  const ids = created.filter((t) => t.thread_id === threadId && t.id < start).map((t) => t.id);
  return (await readThreadRows(c, threadId, ids)).map(toEventRow);
}

function pageStart(ids: string[], rows: JoinedRow[], messages: number): string | undefined {
  const anchors = new Set(
    rows.filter((r) => MESSAGE_ANCHOR_EVENTS.has(r.type) && toThreadItem(r)).map((r) => r.id),
  );
  let seen = 0;
  for (const id of ids) {
    if (anchors.has(id)) seen += 1;
    if (seen === messages) return id;
  }
  return ids[ids.length - 1];
}

export async function listThreadPage(
  pool: pg.Pool,
  userId: string,
  threadId: string,
  before: string | null,
  messages: number,
): Promise<ThreadPage> {
  return withUserContext(pool, userId, async (c) => {
    const ids = await lookupIds(c, THREAD_EVENT_IDS_SQL, threadId, before);
    const rows = await readThreadRows(c, threadId, ids);
    const start = pageStart(ids, rows, messages) ?? '';
    const shown = rows.filter((r) => r.id >= start);
    const events = shown.flatMap((r) => toThreadItem(r) ?? []);
    const atStart = start === ids[ids.length - 1] && ids.length < MAX_PAGE_EVENTS;
    const endedTasks = await readEndedTasks(c, threadId, shown, start);
    const page = { events, prevBefore: start === '' || atStart ? null : start, endedTasks };
    if (before !== null) return page;
    const open = start === '' ? [] : await lookupIds(c, THREAD_OPEN_TASK_IDS_SQL, threadId, start);
    return { ...page, openTasks: (await readThreadRows(c, threadId, open)).map(toEventRow) };
  });
}
