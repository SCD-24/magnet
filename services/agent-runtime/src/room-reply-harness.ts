import { Code, ConnectError } from '@connectrpc/connect';
import { Outcome } from '@magnet/guard-proto';
import type { ActionOutcome } from '@magnet/guard-proto';
import {
  AGENT_REPLY_VIA_ROOM_POST,
  AGENT_REPLY_VIA_ROUTINE_DELIVERY,
  attachmentRefSchema,
} from '@magnet/runtime-contracts';
import type { AttachmentRef } from '@magnet/runtime-contracts';
import { createLogger } from '@magnet/service-kit';
import { vi } from 'vitest';
import type { Mock } from 'vitest';
import type pg from 'pg';
import type { GuardClient, MessageProposal } from './agent-message-guard.js';
import type { ChannelTaskInput } from './delivery-types.js';
import { SELECT_ACTIVE_PAUSE } from './room-pause-state.js';
import { createRoomReplySubscriber } from './room-reply-subscriber.js';

export const USER = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
export const ROOM = '01ARZ3NDEKTSV4RRFFQ69G5FAW';
export const REPLY = '01ARZ3NDEKTSV4RRFFQ69G5FAY';
export const TASK = '01ARZ3NDEKTSV4RRFFQ69G5FAZ';
export const CORR = '01ARZ3NDEKTSV4RRFFQ69G5FB0';
export const SENDER = '01ARZ3NDEKTSV4RRFFQ69G5FB1';
export const A = '01ARZ3NDEKTSV4RRFFQ69G5FB2';
export const B = '01ARZ3NDEKTSV4RRFFQ69G5FB3';
export const APPROVAL = '01ARZ3NDEKTSV4RRFFQ69G5FB4';
export const NEXT_REPLY = '01ARZ3NDEKTSV4RRFFQ69G5FB5';
export const C = '01ARZ3NDEKTSV4RRFFQ69G5FB6';
/** The recipient's active definition version; each woken task is pinned to it (#350). */
export const RECIPIENT_VERSION = 4;
const logger = createLogger('test', 'silent');

/** A pinned reference as the room's source message carries it (passes attachmentRefSchema). */
export const SOURCE_ATTACHMENT: AttachmentRef = attachmentRefSchema.parse({
  path: 'uploads/brief.pdf',
  version: 3,
  sha256: 'b'.repeat(64),
  name: 'brief.pdf',
  mediaType: 'application/pdf',
  size: 2048,
});

const HANDLES: Record<string, string> = { a: A, b: B, c: C, sender: SENDER, outsider: 'Z' };

interface Seen {
  tasks: {
    agentId: string;
    hop: number;
    correlationId: string | null;
    requestedBy: string;
    definitionVersion: number | null;
  }[];
  events: { type: string; payload: Record<string, unknown> }[];
  seeded: number;
  /** Event ids the cursor was saved at. */
  cursor: string[];
}

export interface RouteOpts {
  parentHop?: number;
  room?: boolean;
  /** Agents in the room (default 4: the sender, A, B and C). */
  members?: number;
  taint?: string[];
  /** The payload's origin field; any shape, as the worker is not trusted. */
  origin?: unknown;
  /** The event is a room post, or a routine run's delivered result. */
  via?: typeof AGENT_REPLY_VIA_ROOM_POST | typeof AGENT_REPLY_VIA_ROUTINE_DELIVERY;
  guard?: GuardClient;
  /** The reply answers a side question. */
  side?: boolean;
  /**
   * The mentioned member's task for this reply already exists (a lookback replay): true for every
   * member, or the ids of the members it exists for.
   */
  woken?: boolean | string[];
  /** The room lookup fails with a plain error (a database fault, not a Guard failure). */
  roomFails?: boolean;
  /** The handle lookup fails with a plain error (a registry fault other than NotFound). */
  resolveFails?: boolean;
  /** Drain passes to run (a failed pass leaves the reply to the next). */
  drains?: number;
  /** A further reply after the first, in the same batch. */
  next?: string;
  /** The further reply comes from this task and agent, whose own parent task has this hop. */
  nextFrom?: { taskId: string; agentId: string; parentHop: number; correlationId?: string };
  /** Tasks the conversation already has (the wake cap counts them). */
  corrTasks?: number;
  /** Per-event retry cap, the clock it reads, and failing inserts of dropped notes. */
  wakeRetry?: { maxAttempts: number; maxAgeMs: number };
  now?: () => number;
  recordFails?: boolean;
  /** The conversation's source message.received (trust 'user', id CORR) carries these. */
  sourceAttachments?: AttachmentRef[];
  /** The user paused the room (an open room.paused PAUSE_ID). */
  paused?: boolean;
  /** The room reads live for the routing and archived on the task insert's own read (#1214 L1). */
  archivedAtInsert?: boolean;
}

/** The open user pause of the room when RouteOpts.paused is set. */
export const PAUSE_ID = '01ARZ3NDEKTSV4RRFFQ69G5FB7';

/** A routed reply's record: what it wrote, the workflow-start and handle mocks, inputs and alerts. */
type Routed = Seen & {
  start: Mock;
  resolveHandle: Mock<(r: { handle: string }) => Promise<{ id: string }>>;
  inputs: ChannelTaskInput[];
  alerts: { event: string; fields: Record<string, unknown> }[];
};

export async function route(text: string, opts: RouteOpts = {}): Promise<Routed> {
  const seen: Seen = { tasks: [], events: [], seeded: 0, cursor: [] };
  const alerts: { event: string; fields: Record<string, unknown> }[] = [];
  const base = {
    ...{ taskId: TASK, threadId: ROOM, agentId: SENDER, text },
    ...(opts.via === undefined ? {} : { via: opts.via }),
    ...(opts.side === undefined ? {} : { side: opts.side }),
    ...(opts.origin === undefined ? {} : { origin: opts.origin }),
  };
  const payload = opts.taint === undefined ? base : { ...base, taint: opts.taint };
  const rows = [{ id: REPLY, user_id: USER, payload }];
  if (opts.next !== undefined) {
    const from = opts.nextFrom;
    const who = from === undefined ? {} : { taskId: from.taskId, agentId: from.agentId };
    const next = { ...payload, ...who, text: opts.next };
    rows.push({ id: NEXT_REPLY, user_id: USER, payload: next });
  }
  const run = (sql: string, params: unknown[] = []): Promise<unknown> => {
    if (sql.includes('ON CONFLICT (name) DO NOTHING')) seen.seeded += 1;
    if (sql.startsWith('SELECT id, user_id, payload')) return Promise.resolve({ rows });
    if (sql === SELECT_ACTIVE_PAUSE) {
      return Promise.resolve({ rows: opts.paused === true ? [{ id: PAUSE_ID }] : [] });
    }
    if (sql.includes("'room.wake_held'")) {
      const payload = JSON.parse(params[1] as string) as Record<string, unknown>;
      seen.events.push({ type: 'room.wake_held', payload });
      return Promise.resolve({ rows: [], rowCount: 1 });
    }
    if (sql.includes('runtime.subscription_cursor') && sql.includes('GREATEST')) {
      seen.cursor.push(String(params[1]));
    }
    if (sql.includes("type = 'message.received'")) {
      const mine = sql.includes("trust = 'user'") && params[0] === CORR;
      const payload = { threadId: ROOM, text: 'see attached', attachments: opts.sourceAttachments };
      return Promise.resolve({ rows: mine && opts.sourceAttachments ? [{ payload }] : [] });
    }
    if (sql.includes('FROM runtime.room_member')) {
      const ids = [SENDER, A, B, C, ...Array.from({ length: 16 }, (_, i) => `M${i}`)];
      return Promise.resolve({
        rows: ids.slice(0, opts.members ?? 4).map((agent_id) => ({ agent_id, wake: 'mention' })),
      });
    }
    if (sql.includes('SELECT archived_at FROM runtime.room')) {
      const archived = opts.archivedAtInsert === true;
      return Promise.resolve({ rows: archived ? [{ archived_at: new Date() }] : [] });
    }
    if (sql.includes('FROM runtime.room WHERE')) {
      if (opts.roomFails === true) return Promise.reject(new Error('db down'));
      const rows = opts.room === false ? [] : [{ lead_agent_id: null, archived_at: null }];
      return Promise.resolve({ rows });
    }
    if (sql.includes('count(*)') && sql.includes('FROM runtime.task')) {
      return Promise.resolve({ rows: [{ n: opts.corrTasks ?? 0 }] });
    }
    if (
      !sql.startsWith('INSERT INTO runtime.task') &&
      sql.includes('FROM runtime.task') &&
      sql.includes('hop, correlation_id')
    ) {
      const from = opts.nextFrom;
      if (from !== undefined && from.taskId === params[0] && from.agentId === params[1]) {
        const row = { hop: from.parentHop, correlation_id: from.correlationId ?? CORR };
        return Promise.resolve({ rows: [row] });
      }
      return Promise.resolve({ rows: [{ hop: opts.parentHop ?? 0, correlation_id: CORR }] });
    }
    if (sql.startsWith('SELECT 1 FROM runtime.task')) {
      const w = opts.woken;
      const yes = w === true || (Array.isArray(w) && w.includes(String(params[1])));
      if (yes) return Promise.resolve({ rows: [{}] });
    }
    if (sql.startsWith('SELECT 1 FROM event_log.event')) {
      // recordDropped's once-per-message (per recipient, when it names one) check.
      const dup = seen.events.some(
        (e) =>
          e.type === 'agent.message.dropped' &&
          e.payload['messageId'] === params[1] &&
          (params[2] === null || e.payload['recipientAgentId'] === params[2]),
      );
      return Promise.resolve({ rows: dup ? [{}] : [] });
    }
    if (sql.startsWith('INSERT INTO event_log.event') && sql.includes('NULL, NULL')) {
      seen.events.push({
        type: params[1] as string,
        payload: JSON.parse(params[2] as string) as Record<string, unknown>,
      });
    }
    if (sql.startsWith('INSERT INTO event_log.event') && params[3] === 'agent.message.dropped') {
      if (opts.recordFails === true) return Promise.reject(new Error('db down'));
      const body = JSON.parse(params[4] as string) as Record<string, unknown>;
      if (sql.includes('ON CONFLICT')) {
        // The pause unique index: one row per (threadId, correlationId, reason, messageId, recipient).
        const key = (p: Record<string, unknown>) =>
          [
            ...[p['threadId'] ?? '', p['correlationId'], p['reason']],
            ...[p['messageId'] ?? '', p['recipientAgentId'] ?? ''],
          ].join('|');
        const dup = seen.events.some(
          (e) => e.type === 'agent.message.dropped' && key(e.payload) === key(body),
        );
        if (dup) {
          return Promise.resolve({ rows: [], rowCount: 0 });
        }
      }
      seen.events.push({ type: 'agent.message.dropped', payload: body });
    }
    if (sql.startsWith('INSERT INTO runtime.task')) {
      seen.tasks.push({
        agentId: params[1] as string,
        hop: params[7] as number,
        correlationId: params[8] as string | null,
        requestedBy: params[6] as string,
        definitionVersion: params[9] as number | null,
      });
      return Promise.resolve({ rows: [{ id: TASK }] });
    }
    return Promise.resolve({ rows: [] });
  };
  const client = { query: run, release: vi.fn() };
  const pool = { query: run, connect: () => Promise.resolve(client) } as unknown as pg.Pool;
  const start = vi.fn().mockResolvedValue({});
  const resolveHandle = vi.fn((r: { handle: string }) => {
    if (opts.resolveFails === true) return Promise.reject(new Error('registry down'));
    const id = HANDLES[r.handle];
    return id === undefined
      ? Promise.reject(new ConnectError('x', Code.NotFound))
      : Promise.resolve({ id });
  });
  const getAgent = vi
    .fn()
    .mockResolvedValue({ id: A, definitionVersion: String(RECIPIENT_VERSION) });
  const sub = createRoomReplySubscriber({
    pool,
    listenClientFactory: () => Promise.reject(new Error('unused')),
    agents: { getAgent, resolveHandle, getDefaultAgent: vi.fn() },
    temporal: { workflow: { start } },
    logger,
    newId: () => TASK,
    ...(opts.guard === undefined ? {} : { guard: opts.guard }),
    ...(opts.wakeRetry === undefined ? {} : { wakeRetry: opts.wakeRetry }),
    ...(opts.now === undefined ? {} : { now: opts.now }),
    alerts: {
      record: (event: string, fields: Record<string, unknown>) =>
        void alerts.push({ event, fields }),
    },
  });
  for (let i = 0; i < (opts.drains ?? 1); i += 1) await sub.drain();
  const inputs = start.mock.calls.map((c) => (c[1] as { args: [ChannelTaskInput] }).args[0]);
  return { ...seen, start, resolveHandle, inputs, alerts };
}

/**
 * A fake Guard that answers each proposal with the next of `results` (the last one repeats; an
 * Error is thrown) and records them.
 */
export function guardOf(...results: (Outcome | Error)[]) {
  const proposals: MessageProposal[] = [];
  const guard: GuardClient = {
    proposeAction: (p) => {
      const result = results[Math.min(proposals.length, results.length - 1)] as Outcome | Error;
      proposals.push(p);
      if (result instanceof Error) return Promise.reject(result);
      const out = { outcome: result, approvalId: APPROVAL, reason: '', result: new Uint8Array() };
      return Promise.resolve(out as ActionOutcome);
    },
  };
  return { guard, proposals };
}

/**
 * A fake Guard whose answers are per destination (`agent:<id>`): each destination walks its own
 * list of results (the last repeats), whatever order the concurrent proposals arrive in.
 */
export function guardByDestination(plan: Record<string, (Outcome | Error)[]>) {
  const proposals: MessageProposal[] = [];
  const calls = new Map<string, number>();
  const guard: GuardClient = {
    proposeAction: (p) => {
      proposals.push(p);
      const results = plan[p.destination] ?? [new Error(`unplanned ${p.destination}`)];
      const n = calls.get(p.destination) ?? 0;
      calls.set(p.destination, n + 1);
      const result = results[Math.min(n, results.length - 1)] as Outcome | Error;
      if (result instanceof Error) return Promise.reject(result);
      const out = { outcome: result, approvalId: APPROVAL, reason: '', result: new Uint8Array() };
      return Promise.resolve(out as ActionOutcome);
    },
  };
  return { guard, proposals };
}

/** Route with fake timers, so the backoff retry a failed drain pass schedules never fires. */
export async function routeWithRetryHeld(text: string, opts: RouteOpts): Promise<Routed> {
  vi.useFakeTimers();
  try {
    return await route(text, opts);
  } finally {
    vi.clearAllTimers();
    vi.useRealTimers();
  }
}

export type Dropped = { events: { type: string; payload: Record<string, unknown> }[] };
export const droppedReasons = (r: Dropped) =>
  r.events.filter((e) => e.type === 'agent.message.dropped').map((e) => e.payload['reason']);
