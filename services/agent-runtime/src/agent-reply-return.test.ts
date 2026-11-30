import { Outcome } from '@magnet/guard-proto';
import {
  AGENT_REPLY_VIA_ROOM_POST,
  AGENT_REPLY_VIA_ROUTINE_DELIVERY,
} from '@magnet/runtime-contracts';
import { createLogger } from '@magnet/service-kit';
import type pg from 'pg';
import { ulid } from 'ulid';
import { describe, expect, it, vi } from 'vitest';
import type { GuardClient } from './agent-message-guard.js';
import { deriveRequestId } from './agent-message-recipients.js';
import {
  createAgentReplyReturnSubscriber,
  createTaskFailedReturnSubscriber,
  returnApprovedAnswer,
} from './agent-reply-return.js';
import {
  A,
  APPROVAL,
  B,
  CORR,
  REPLY,
  ROOM,
  SENDER,
  TASK,
  USER,
  droppedReasons,
  guardOf,
} from './room-reply-harness.js';

const MESSAGE = '01ARZ3NDEKTSV4RRFFQ69G5FC0';
const SOURCE_EVENT = '01ARZ3NDEKTSV4RRFFQ69G5FC1';
const SENDER_THREAD = '01ARZ3NDEKTSV4RRFFQ69G5FC2';
const DM_THREAD = '01ARZ3NDEKTSV4RRFFQ69G5FC3';
const SENDER_TASK = '01ARZ3NDEKTSV4RRFFQ69G5FC4';
const ERROR = 'connect ECONNREFUSED 10.0.0.7:5432 secret-token';
const logger = createLogger('test', 'silent');

/** The agent.message event payload that woke A's task: a direct message from SENDER. */
const SOURCE = {
  ...{ messageId: MESSAGE, userId: USER, senderAgentId: SENDER, recipientAgentId: A },
  ...{ threadId: DM_THREAD, correlationId: CORR, idempotencyKey: 'k1', hop: 0 },
  ...{ senderTaskId: SENDER_TASK, priority: 'normal', senderThreadId: SENDER_THREAD },
};

interface Opts {
  /** Which event A's task ended with. */
  kind?: 'reply' | 'failed';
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
  /** The reply text (default 'the answer is 42'). */
  text?: string;
  /** The event is a room post, or a routine run's delivered result. */
  via?: typeof AGENT_REPLY_VIA_ROOM_POST | typeof AGENT_REPLY_VIA_ROUTINE_DELIVERY;
}

interface Written {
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

function sourceRows(opts: Opts, params: unknown[]) {
  if (opts.source === null || params[0] !== TASK || params[1] !== A) return [];
  const payload = Object.fromEntries(
    Object.entries({ ...SOURCE, ...opts.source }).filter(([, v]) => v !== undefined),
  );
  return [{ definition_version: 7, event_id: SOURCE_EVENT, payload }];
}

function toWritten(p: unknown[]): Written {
  const [id, , sender, recipient, threadId, correlationId, inReplyTo, key, hop, senderTaskId] = p;
  return {
    ...{ id, sender, recipient, threadId, correlationId, inReplyTo, key, hop, senderTaskId },
    ...{ text: p[10], roomId: p[13] },
  } as Written;
}

async function run(opts: Opts = {}) {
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
  const create =
    opts.kind === 'failed' ? createTaskFailedReturnSubscriber : createAgentReplyReturnSubscriber;
  const sub = create(deps);
  for (let i = 0; i < (opts.drains ?? 1); i += 1) await sub.drain();
  const sent = events.filter((e) => e.type === 'agent.message').map((e) => e.payload);
  return { messages, events, sent, deps, row };
}

describe('agent reply return', () => {
  it('returns a direct message reply to its sender, in the sender thread, one hop further', async () => {
    const g = guardOf(Outcome.ALLOW);
    const r = await run({ guard: g.guard, source: { hop: 1 } });
    expect(r.messages).toEqual([
      {
        ...{ id: expect.any(String), sender: A, recipient: SENDER, threadId: SENDER_THREAD },
        ...{ correlationId: CORR, inReplyTo: MESSAGE, hop: 2, senderTaskId: TASK },
        ...{ key: deriveRequestId(SOURCE_EVENT, SENDER), text: 'the answer is 42', roomId: null },
      },
    ]);
    expect(r.sent).toEqual([
      expect.objectContaining({ recipientAgentId: SENDER, inReplyTo: MESSAGE, hop: 2 }),
    ]);
    // The return names the answering task's thread: the source message's thread, which woke it.
    expect(r.sent[0]).toMatchObject({ senderThreadId: SOURCE.threadId });
    expect(g.proposals).toHaveLength(1);
    expect(g.proposals[0]).toMatchObject({ destination: `agent:${SENDER}`, taint: [] });
  });

  it.each([AGENT_REPLY_VIA_ROOM_POST, AGENT_REPLY_VIA_ROUTINE_DELIVERY] as const)(
    'never returns a %s reply as the answer, and leaves the task to answer later',
    async (via) => {
      const g = guardOf(Outcome.ALLOW);
      const r = await run({ guard: g.guard, via });
      expect(r.messages).toEqual([]);
      expect(g.proposals).toEqual([]);
      expect(r.events).toEqual([]);
      expect(await returnApprovedAnswer(r.deps as never, r.row)).toBe(false);
    },
  );

  it('falls back to the message thread when the message names no sender thread', async () => {
    const r = await run({ source: { senderThreadId: undefined } });
    expect(r.messages.map((m) => m.threadId)).toEqual([DM_THREAD]);
  });

  it.each<[string, Opts]>([
    ['a reply', {}],
    ['a failure notice', { kind: 'failed' }],
  ])('writes nothing into an archived sender thread for %s', async (_what, opts) => {
    const g = guardOf(Outcome.ALLOW);
    const r = await run({ ...opts, guard: g.guard, archived: [SENDER_THREAD] });
    expect(r.messages).toEqual([]);
    expect(r.events).toEqual([]);
    // Archived is checked before the Guard is asked: nothing is proposed for a write that is refused.
    expect(g.proposals).toEqual([]);
  });

  it('writes nothing for an approved held return when the sender thread was archived since', async () => {
    const g = guardOf(Outcome.ALLOW);
    const r = await run({ guard: g.guard, archived: [SENDER_THREAD], drains: 0 });
    expect(await returnApprovedAnswer(r.deps as never, r.row)).toBe(true);
    expect(r.messages).toEqual([]);
    expect(g.proposals).toEqual([]);
  });

  it('still returns to a sender thread whose state row is not archived (another thread is)', async () => {
    const g = guardOf(Outcome.ALLOW);
    const r = await run({ guard: g.guard, archived: [DM_THREAD] });
    expect(r.messages.map((m) => m.threadId)).toEqual([SENDER_THREAD]);
  });

  it('carries the reply taint to the Guard and onto the returned message', async () => {
    const g = guardOf(Outcome.ALLOW);
    const r = await run({ guard: g.guard, taint: ['web'] });
    expect(g.proposals[0]).toMatchObject({ taint: ['web'] });
    expect(r.sent[0]).toMatchObject({ taint: ['web'] });
  });

  it('carries the reply origin onto the returned message, and not to the Guard', async () => {
    const origin = [
      { host: 'a.example', firstSeen: '2026-01-01T00:00:00.000Z', via: 'web__fetch' },
    ];
    const g = guardOf(Outcome.ALLOW);
    const r = await run({ guard: g.guard, taint: ['web'], origin });
    expect(r.sent[0]).toMatchObject({ taint: ['web'], origin });
    expect(JSON.stringify(g.proposals)).not.toContain('a.example');
  });

  it.each<[string, Opts]>([
    ['a room task', { source: { roomId: ROOM, threadId: ROOM } }],
    ['a user task', { source: null }],
    ['a task woken by a reply', { source: { inReplyTo: SENDER_TASK } }],
    ['a task woken by a message to another agent', { source: { recipientAgentId: B } }],
    ['a task that replied explicitly', { answered: true }],
    ['a delegated task', { source: { kind: 'delegation' } }],
  ])('returns nothing for %s', async (_why, opts) => {
    const g = guardOf(Outcome.ALLOW);
    const r = await run({ ...opts, guard: g.guard });
    expect(r.messages).toEqual([]);
    expect(r.events).toEqual([]);
    expect(g.proposals).toEqual([]);
  });

  it('a Guard BLOCK records guard_denied and writes nothing', async () => {
    const r = await run({ guard: guardOf(Outcome.BLOCK).guard });
    expect(r.messages).toEqual([]);
    expect(droppedReasons(r)).toEqual(['guard_denied']);
    expect(r.events[0]?.payload).toMatchObject({
      ...{ senderAgentId: A, recipientAgentId: SENDER, senderTaskId: TASK },
      ...{ threadId: SENDER_THREAD, correlationId: CORR, messageId: REPLY },
    });
  });

  it('a tainted reply the Guard ASKs about is held on its approval and writes nothing', async () => {
    const r = await run({ guard: guardOf(Outcome.ASK).guard, taint: ['web'] });
    expect(r.messages).toEqual([]);
    expect(droppedReasons(r)).toEqual(['taint_held']);
    expect(r.events[0]?.payload).toMatchObject({ approvalId: APPROVAL });
  });

  it('over the hop limit records hop_limit, asks no Guard and writes nothing', async () => {
    const g = guardOf(Outcome.ALLOW);
    const r = await run({ guard: g.guard, source: { hop: 3 } });
    expect(r.messages).toEqual([]);
    expect(g.proposals).toEqual([]);
    expect(droppedReasons(r)).toEqual(['hop_limit']);
    expect(r.events[0]?.payload).toMatchObject({ hop: 4, limit: 3, threadId: SENDER_THREAD });
  });

  it('cuts a reply over the size cap at a character boundary', async () => {
    const r = await run({ text: `a${'é'.repeat(9000)}` });
    const text = r.messages[0]?.text ?? '';
    expect(new TextEncoder().encode(text).length).toBe(16383);
    expect(text).not.toContain('\uFFFD');
  });

  it('a replayed reply writes nothing new and asks no Guard again', async () => {
    const g = guardOf(Outcome.ALLOW);
    const r = await run({ guard: g.guard, drains: 2 });
    expect(r.messages).toHaveLength(1);
    expect(r.sent).toHaveLength(1);
    expect(g.proposals).toHaveLength(1);
  });
});

describe('agent reply return: an approved held return', () => {
  it('is written once on approval, to the sender in its thread, in reply to the message', async () => {
    const g = guardOf(Outcome.ASK, Outcome.ALLOW);
    const r = await run({ guard: g.guard, taint: ['web'] });
    expect(droppedReasons(r)).toEqual(['taint_held']);
    expect(await returnApprovedAnswer(r.deps, r.row)).toBe(true);
    // A replayed approval finds the return already written.
    expect(await returnApprovedAnswer(r.deps, r.row)).toBe(true);
    expect(r.messages).toEqual([
      expect.objectContaining({ sender: A, recipient: SENDER, threadId: SENDER_THREAD }),
    ]);
    expect(r.messages[0]).toMatchObject({ inReplyTo: MESSAGE, roomId: null });
    expect(r.events.filter((e) => e.type === 'agent.message')).toHaveLength(1);
    expect(new Set(g.proposals.map((p) => p.requestId))).toEqual(
      new Set([deriveRequestId(SOURCE_EVENT, SENDER)]),
    );
  });

  it('leaves a room reply alone: false, nothing written', async () => {
    const g = guardOf(Outcome.ALLOW);
    const r = await run({ guard: g.guard, source: { roomId: ROOM, threadId: ROOM } });
    expect(await returnApprovedAnswer(r.deps, r.row)).toBe(false);
    expect(r.messages).toEqual([]);
    expect(r.events).toEqual([]);
    expect(g.proposals).toEqual([]);
  });
});

describe('agent reply return: failed task', () => {
  it('returns a fixed notice naming the handle, never the error', async () => {
    const r = await run({ kind: 'failed', handle: 'bee' });
    expect(r.messages.map((m) => m.text)).toEqual(['@bee could not answer (the task failed).']);
    expect(r.messages[0]).toMatchObject({ recipient: SENDER, inReplyTo: MESSAGE, hop: 1 });
    expect(JSON.stringify([r.messages, r.events])).not.toContain(ERROR);
  });

  it.each<[string, Opts]>([
    ['the lookup fails', { handle: new Error('registry down') }],
    ['the agent has no handle', {}],
  ])('names the agent id when %s', async (_why, opts) => {
    const r = await run({ ...opts, kind: 'failed' });
    expect(r.messages.map((m) => m.text)).toEqual([`@${A} could not answer (the task failed).`]);
  });

  it('returns nothing for a failed user task', async () => {
    const r = await run({ kind: 'failed', source: null });
    expect(r.messages).toEqual([]);
  });
});
