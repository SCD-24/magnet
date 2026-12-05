import {
  AGENT_REPLY_VIA_ROOM_POST,
  AGENT_REPLY_VIA_ROUTINE_DELIVERY,
} from '@magnet/runtime-contracts';
import { createLogger } from '@magnet/service-kit';
import type pg from 'pg';
import { ulid } from 'ulid';
import { vi } from 'vitest';
import type { GuardClient } from './agent-message-guard.js';
import type { EventRow, RoutingDeps } from './routing.js';
import type { SubscriberDeps } from './subscriber.js';
import {
  createAgentReplyReturnSubscriber,
  createTaskCancelledReturnSubscriber,
  createTaskFailedReturnSubscriber,
} from './agent-reply-return.js';
import { A, CORR, REPLY, ROOM, SENDER, TASK, USER } from './room-reply-harness.js';

export const MESSAGE = '01ARZ3NDEKTSV4RRFFQ69G5FC0';
export const SOURCE_EVENT = '01ARZ3NDEKTSV4RRFFQ69G5FC1';
export const SENDER_THREAD = '01ARZ3NDEKTSV4RRFFQ69G5FC2';
export const DM_THREAD = '01ARZ3NDEKTSV4RRFFQ69G5FC3';
export const SENDER_TASK = '01ARZ3NDEKTSV4RRFFQ69G5FC4';
export const WAKE = '01ARZ3NDEKTSV4RRFFQ69G5FC5';
export const CHILD = '01ARZ3NDEKTSV4RRFFQ69G5FC6';
export const ERROR = 'connect ECONNREFUSED 10.0.0.7:5432 secret-token';
const logger = createLogger('test', 'silent');

/** The agent.message event payload that woke A's task: a direct message from SENDER. */
export const SOURCE = {
  ...{ messageId: MESSAGE, userId: USER, senderAgentId: SENDER, recipientAgentId: A },
  ...{ threadId: DM_THREAD, correlationId: CORR, idempotencyKey: 'k1', hop: 0 },
  ...{ senderTaskId: SENDER_TASK, priority: 'normal', senderThreadId: SENDER_THREAD },
};

export interface Opts {
  /** Which event A's task ended with. */
  kind?: 'reply' | 'failed' | 'cancelled';
  /** Fields over SOURCE; null: the task was not woken by an agent message (a user task). */
  source?: Record<string, unknown> | null;
  taint?: string[];
  origin?: unknown;
  guard?: GuardClient;
  /** The task already sent a message in reply to the source. */
  answered?: boolean;
  /** Thread ids whose state row is archived (/archive, /rewind). */
  archived?: string[];
  drains?: number;
  /** A's registry handle; an Error makes the lookup fail. */
  handle?: string | Error;
  /** The cancel reason of a 'cancelled' event (default 'user'). */
  reason?: string;
  /** Tenant of a 'cancelled' event, over USER: an event of another tenant. */
  cancelUser?: string;
  /** The reply text (default 'the answer is 42'). */
  text?: string;
  /** Tasks by id, over the default (TASK started by SOURCE): a wake continuation chain. */
  tasks?: Record<string, TaskRow>;
  /** The event is a room post, or a routine run's delivered result. */
  via?: typeof AGENT_REPLY_VIA_ROOM_POST | typeof AGENT_REPLY_VIA_ROUTINE_DELIVERY;
}

export interface Written {
  id: string;
  sender: string;
  recipient: string;
  threadId: string;
  correlationId: string;
  inReplyTo: string | null;
  key: string;
  hop: number;
  senderTaskId: string;
  text: string;
  roomId: string | null;
}

function eventRow(opts: Opts) {
  if (opts.kind === 'cancelled') {
    const payload = {
      ...{ taskId: TASK, threadId: DM_THREAD, agentId: A },
      reason: opts.reason ?? 'user',
    };
    return {
      type: 'task.cancelled',
      row: { id: REPLY, user_id: opts.cancelUser ?? USER, payload },
    };
  }
  if (opts.kind === 'failed') {
    const payload = {
      taskId: TASK,
      threadId: DM_THREAD,
      agentId: A,
      error: ERROR,
      code: 'unknown',
    };
    return { type: 'task.failed', row: { id: REPLY, user_id: USER, payload } };
  }
  const base = {
    taskId: TASK,
    threadId: DM_THREAD,
    agentId: A,
    text: opts.text ?? 'the answer is 42',
  };
  const payload = {
    ...base,
    ...(opts.taint === undefined ? {} : { taint: opts.taint }),
    ...(opts.origin === undefined ? {} : { origin: opts.origin }),
    ...(opts.via === undefined ? {} : { via: opts.via }),
  };
  return { type: 'agent.reply', row: { id: REPLY, user_id: USER, payload } };
}

/** One task as the source read sees it: owner, tenant, parent and the event that started it. */
export interface TaskRow {
  owner?: string;
  user?: string;
  parent?: string | null;
  type: 'agent.message' | 'computer.wake_fired';
  eventId: string;
  payload: Record<string, unknown>;
}

/** A computer.wake_fired payload: `agent` registered the wake in task `registrant`. */
export function wakePayload(registrant: string, agent = A) {
  const ids = { wakeId: WAKE, vmId: WAKE, agentId: agent, taskId: registrant };
  return { ...ids, kind: 'program', reason: 'condition', firedAt: 1, note: 'n' };
}

function sourceRows(opts: Opts, params: unknown[]) {
  const defaults: Record<string, TaskRow> = {};
  if (opts.source !== null) {
    const payload = Object.fromEntries(
      Object.entries({ ...SOURCE, ...opts.source }).filter(([, v]) => v !== undefined),
    );
    defaults[TASK] = { type: 'agent.message', eventId: SOURCE_EVENT, payload };
  }
  const task = { ...defaults, ...opts.tasks }[params[0] as string];
  if (task === undefined) return [];
  // The query itself filters the owner and the tenant: a task of another agent or user is no row.
  if ((task.owner ?? A) !== params[1] || (task.user ?? USER) !== params[2]) return [];
  const parent = task.parent ?? null;
  return [
    {
      definition_version: 7,
      parent_task_id: parent,
      event_id: task.eventId,
      type: task.type,
      payload: task.payload,
    },
  ];
}

function toWritten(p: unknown[]): Written {
  const [id, , sender, recipient, threadId, correlationId, inReplyTo, key, hop, senderTaskId] = p;
  return {
    ...{ id, sender, recipient, threadId, correlationId, inReplyTo, key, hop, senderTaskId },
    ...{ text: p[10], roomId: p[13] },
  } as Written;
}

/** What a run produced: the messages and events written, and the deps and row it ran on. */
export interface RunResult {
  messages: Written[];
  events: { type: string; payload: Record<string, unknown> }[];
  sent: Record<string, unknown>[];
  deps: RoutingDeps & SubscriberDeps;
  row: EventRow;
}

/** Drain one return subscriber over one answering event, with a fake pool and Guard. */
export async function run(opts: Opts = {}): Promise<RunResult> {
  const messages: Written[] = [];
  const events: { type: string; payload: Record<string, unknown> }[] = [];
  const { type, row } = eventRow(opts);
  const query = (sql: string, params: unknown[] = []): Promise<unknown> => {
    const rows = (r: unknown[], rowCount = r.length) => Promise.resolve({ rows: r, rowCount });
    if (sql.startsWith('SELECT id, user_id, payload')) {
      return rows(sql.includes(`'${type}'`) ? [row] : []);
    }
    if (sql.includes('FROM runtime.thread_state')) {
      const hit = (opts.archived ?? []).includes(params[0] as string);
      return rows([{ archived_at: hit ? new Date() : null }]);
    }
    if (sql.includes('JOIN event_log.event')) return rows(sourceRows(opts, params));
    if (sql.includes('in_reply_to = $2')) {
      const hit = messages.some((m) => m.senderTaskId === params[0] && m.inReplyTo === params[1]);
      return rows(opts.answered === true || hit ? [{}] : []);
    }
    if (sql.includes('idempotency_key = $3')) {
      return rows(messages.filter((m) => m.sender === params[1] && m.key === params[2]));
    }
    if (sql.startsWith('INSERT INTO runtime.agent_message')) {
      messages.push(toWritten(params));
      return rows([{ id: params[0] }]);
    }
    if (sql.startsWith('SELECT 1 FROM event_log.event')) {
      const dup = events.some((e) => e.type === params[0] && e.payload['messageId'] === params[1]);
      return rows(dup ? [{}] : []);
    }
    if (sql.startsWith('INSERT INTO event_log.event')) {
      const payload = JSON.parse(params[4] as string) as Record<string, unknown>;
      const dup = sql.includes('ON CONFLICT') && events.some((e) => e.type === params[3]);
      if (dup) return rows([], 0);
      events.push({ type: params[3] as string, payload });
      return rows([], 1);
    }
    return rows([]);
  };
  const client = { query, release: vi.fn() };
  const pool = { query, connect: () => Promise.resolve(client) } as unknown as pg.Pool;
  const h = opts.handle;
  const getAgent = vi.fn(() =>
    h instanceof Error ? Promise.reject(h) : Promise.resolve({ id: A, handle: h }),
  );
  const deps = {
    ...{ pool, logger, newId: ulid, temporal: { workflow: { start: vi.fn() } } },
    listenClientFactory: () => Promise.reject(new Error('unused')),
    agents: { getAgent, resolveHandle: vi.fn(), getDefaultAgent: vi.fn() },
    ...(opts.guard === undefined ? {} : { guard: opts.guard }),
  };
  const makers = {
    failed: createTaskFailedReturnSubscriber,
    cancelled: createTaskCancelledReturnSubscriber,
    reply: createAgentReplyReturnSubscriber,
  };
  const create = makers[opts.kind ?? 'reply'];
  const sub = create(deps);
  for (let i = 0; i < (opts.drains ?? 1); i += 1) await sub.drain();
  const sent = events.filter((e) => e.type === 'agent.message').map((e) => e.payload);
  return { messages, events, sent, deps: deps as unknown as RunResult['deps'], row };
}

export { A, CORR, REPLY, ROOM, SENDER, TASK, USER };
