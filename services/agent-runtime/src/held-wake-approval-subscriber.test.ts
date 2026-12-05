import { Code, ConnectError } from '@connectrpc/connect';
import { Outcome } from '@magnet/guard-proto';
import type { ActionOutcome } from '@magnet/guard-proto';
import { createLogger } from '@magnet/service-kit';
import { WorkflowExecutionAlreadyStartedError } from '@temporalio/client';
import { describe, expect, it, vi } from 'vitest';
import type pg from 'pg';
import type { GuardClient, MessageProposal } from './agent-message-guard.js';
import { deriveRequestId } from './agent-message-recipients.js';
import type { ChannelTaskInput } from './delivery-types.js';
import {
  createHeldWakeApprovalSubscriber,
  handleApprovalDecided,
} from './held-wake-approval-subscriber.js';

const USER = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const ROOM = '01ARZ3NDEKTSV4RRFFQ69G5FAW';
const REPLY = '01ARZ3NDEKTSV4RRFFQ69G5FAY';
const TASK = '01ARZ3NDEKTSV4RRFFQ69G5FAZ';
const CORR = '01ARZ3NDEKTSV4RRFFQ69G5FB0';
const SENDER = '01ARZ3NDEKTSV4RRFFQ69G5FB1';
const A = '01ARZ3NDEKTSV4RRFFQ69G5FB2';
const APPROVAL = '01ARZ3NDEKTSV4RRFFQ69G5FB4';
const OTHER_APPROVAL = '01ARZ3NDEKTSV4RRFFQ69G5FB5';
const B = '01ARZ3NDEKTSV4RRFFQ69G5FB3';
const APPROVAL_B = '01ARZ3NDEKTSV4RRFFQ69G5FB6';
const SENDER_VERSION = 7;
const ASK = '01ARZ3NDEKTSV4RRFFQ69G5FB7';
const ASK_EVENT = '01ARZ3NDEKTSV4RRFFQ69G5FB8';
const A_THREAD = '01ARZ3NDEKTSV4RRFFQ69G5FB9';
const logger = createLogger('test', 'silent');

/** The taint_held row the room-reply router recorded for @a on REPLY. */
const HELD = {
  ...{ reason: 'taint_held', stage: 'delivery', userId: USER, messageId: REPLY },
  ...{ senderAgentId: SENDER, recipientAgentId: A, senderTaskId: TASK, correlationId: CORR },
  ...{ threadId: ROOM, hop: 1, limit: 0, approvalId: APPROVAL },
};

/** The taint_held row recorded for @b on the same reply. */
const HELD_B = { ...HELD, recipientAgentId: B, approvalId: APPROVAL_B };

const HELD_BY_APPROVAL: Record<string, typeof HELD> = { [APPROVAL]: HELD, [APPROVAL_B]: HELD_B };

const REPLY_PAYLOAD = {
  ...{ taskId: TASK, threadId: ROOM, agentId: SENDER, text: 'over to @a and @b' },
  taint: ['web'],
};

/** The task source row for REPLY's task when A messaged SENDER directly (directAsk). */
const ASK_SOURCE = {
  ...{ definition_version: SENDER_VERSION, event_id: ASK_EVENT, type: 'agent.message' },
  parent_task_id: null,
  payload: {
    ...{ messageId: ASK, userId: USER, senderAgentId: A, recipientAgentId: SENDER },
    ...{ threadId: A_THREAD, correlationId: CORR, idempotencyKey: 'k1', hop: 0 },
    ...{ senderTaskId: TASK, priority: 'normal', senderThreadId: A_THREAD },
  },
};

const decided = (approvalId: string, approved: boolean, id = '01ARZ3NDEKTSV4RRFFQ69G5FC0') => ({
  id,
  user_id: USER,
  payload: { approval_id: approvalId, approved, decided_by: USER, request_id: 'RQ' },
});

/** A fake Guard answering each proposal with the next of `results` (the last repeats). */
function guardOf(...results: (Outcome | Error)[]) {
  const proposals: MessageProposal[] = [];
  const guard: GuardClient = {
    proposeAction: (p) => {
      const result = results[Math.min(proposals.length, results.length - 1)] as Outcome | Error;
      proposals.push(p);
      if (result instanceof Error) return Promise.reject(result);
      const out = { outcome: result, approvalId: '', reason: '', result: new Uint8Array() };
      return Promise.resolve(out as ActionOutcome);
    },
  };
  return { guard, proposals };
}

interface RouteOpts {
  /** Room members now (default SENDER, A and B). */
  members?: readonly string[];
  /** The room was deleted since the hold. */
  roomGone?: boolean;
  /** The recipient agent was deleted since the hold (the registry answers NotFound). */
  agentGone?: boolean;
  guard?: ReturnType<typeof guardOf>;
  /** REPLY's task was woken by a direct message from A, so the held wake is a return to A. */
  directAsk?: boolean;
  /** Per-event retry cap; the config defaults apply when unset. */
  wakeRetry?: { maxAttempts: number; maxAgeMs: number };
  /** An agent the registry reports with no active version. */
  noVersionOf?: string;
}

/** One dropped-wake note the subscriber recorded. */
type Note = Record<string, unknown>;

/** A fake event log, room and task table; tasks insert ON CONFLICT DO NOTHING. */
function fakeDeps(decisions: ReturnType<typeof decided>[], opts: RouteOpts = {}) {
  const tasks = new Set<string>();
  const notes: Note[] = [];
  const alerts: { event: string; fields: Record<string, unknown> }[] = [];
  const cursor: string[] = [];
  const messages: unknown[][] = [];
  const run = (sql: string, params: unknown[] = []): Promise<unknown> => {
    if (sql.includes("type = 'approval.decided'")) return Promise.resolve({ rows: decisions });
    if (sql.includes('runtime.subscription_cursor') && sql.includes('GREATEST')) {
      cursor.push(String(params[1]));
    }
    if (sql.includes("payload->>'approvalId'")) {
      const held = HELD_BY_APPROVAL[String(params[1])];
      return Promise.resolve({ rows: held === undefined ? [] : [{ payload: held }] });
    }
    if (sql.includes("type = 'agent.reply'") && params[0] === REPLY) {
      return Promise.resolve({ rows: [{ id: REPLY, user_id: USER, payload: REPLY_PAYLOAD }] });
    }
    if (sql.includes('JOIN event_log.event')) {
      return Promise.resolve({ rows: opts.directAsk === true ? [ASK_SOURCE] : [] });
    }
    if (sql.startsWith('INSERT INTO runtime.agent_message')) messages.push(params);
    if (sql.includes('FROM runtime.room_member')) {
      const ids = opts.members ?? [SENDER, A, B];
      return Promise.resolve({ rows: ids.map((agent_id) => ({ agent_id, wake: 'mention' })) });
    }
    if (sql.includes('FROM runtime.room WHERE')) {
      const rows = opts.roomGone === true ? [] : [{ lead_agent_id: null, archived_at: null }];
      return Promise.resolve({ rows });
    }
    if (
      !sql.startsWith('INSERT INTO runtime.task') &&
      sql.includes('FROM runtime.task') &&
      sql.includes('hop, correlation_id')
    ) {
      const parent = { hop: 0, correlation_id: CORR, definition_version: SENDER_VERSION };
      return Promise.resolve({ rows: [parent] });
    }
    if (
      sql.startsWith('SELECT 1 FROM runtime.task') ||
      sql.startsWith('SELECT id, unattended FROM runtime.task')
    ) {
      const key = `${String(params[0])}:${String(params[1])}`;
      return Promise.resolve({ rows: tasks.has(key) ? [{ id: TASK }] : [] });
    }
    if (sql.startsWith('INSERT INTO event_log.event') && params[3] === 'agent.message.dropped') {
      notes.push(JSON.parse(params[4] as string) as Note);
    }
    if (sql.includes('count(*)')) return Promise.resolve({ rows: [{ n: 0 }] });
    if (sql.startsWith('INSERT INTO runtime.task')) {
      const key = `${String(params[5])}:${String(params[1])}`;
      if (tasks.has(key)) return Promise.resolve({ rows: [] });
      tasks.add(key);
      return Promise.resolve({ rows: [{ id: TASK }] });
    }
    return Promise.resolve({ rows: [] });
  };
  const client = { query: run, release: vi.fn() };
  const pool = { query: run, connect: () => Promise.resolve(client) } as unknown as pg.Pool;
  // Temporal with REJECT_DUPLICATE: a second start of one workflow id is refused.
  const started = new Set<string>();
  const start = vi.fn((_name: string, o: { workflowId: string }) => {
    if (started.has(o.workflowId)) {
      const dup = new WorkflowExecutionAlreadyStartedError('dup', o.workflowId, 'taskWorkflow');
      return Promise.reject(dup);
    }
    started.add(o.workflowId);
    return Promise.resolve({});
  });
  const getAgent = vi.fn((r: { agentId: string }) =>
    opts.agentGone === true
      ? Promise.reject(new ConnectError('gone', Code.NotFound))
      : Promise.resolve({
          id: r.agentId,
          definitionVersion: r.agentId === opts.noVersionOf ? '' : '4',
        }),
  );
  const g = opts.guard ?? guardOf(Outcome.ALLOW);
  const deps = {
    pool,
    listenClientFactory: () => Promise.reject(new Error('unused')),
    agents: { getAgent, resolveHandle: vi.fn(), getDefaultAgent: vi.fn() },
    temporal: { workflow: { start } },
    logger,
    newId: () => TASK,
    guard: g.guard,
    alerts: {
      record: (event: string, fields: Record<string, unknown>) =>
        void alerts.push({ event, fields }),
    },
    ...(opts.wakeRetry === undefined ? {} : { wakeRetry: opts.wakeRetry }),
  };
  return { deps, tasks, start, started, cursor, notes, alerts, messages, proposals: g.proposals };
}

function resultOf(f: ReturnType<typeof fakeDeps>) {
  const calls = f.start.mock.calls as unknown as [string, { args: [ChannelTaskInput] }][];
  const inputs = calls.map((c) => c[1].args[0]);
  return { ...f, inputs, workflowIds: f.started };
}

/** Run the router over `decisions`, `drains` times, against a fake event log and task table. */
async function route(decisions: ReturnType<typeof decided>[], drains = 1, opts: RouteOpts = {}) {
  const f = fakeDeps(decisions, opts);
  const sub = createHeldWakeApprovalSubscriber(f.deps);
  for (let i = 0; i < drains; i += 1) await sub.drain();
  return resultOf(f);
}

/** Route with fake timers, so the backoff retry a failed drain pass schedules never fires. */
async function routeWithRetryHeld(decisions: ReturnType<typeof decided>[], opts: RouteOpts) {
  vi.useFakeTimers();
  try {
    return await route(decisions, 1, opts);
  } finally {
    vi.clearAllTimers();
    vi.useRealTimers();
  }
}

describe('approving a held room wake', () => {
  it('wakes the member exactly once, still tainted, re-proposed under the held request id', async () => {
    const r = await route([decided(APPROVAL, true)]);
    expect(r.proposals).toHaveLength(1);
    expect(r.proposals[0]).toMatchObject({
      ...{ requestId: deriveRequestId(REPLY, A), destination: `agent:${A}`, taint: ['web'] },
      ...{ taskId: TASK, agentId: SENDER, definitionVersion: String(SENDER_VERSION) },
    });
    expect([...r.tasks]).toEqual([`${REPLY}:${A}`]);
    expect(r.start).toHaveBeenCalledTimes(1);
    expect(r.inputs[0]).toMatchObject({ ownerAgentId: A, sourceEventId: REPLY, taint: ['web'] });
    expect(r.inputs[0]?.userText).toContain('<untrusted_agent_message');
  });

  it('a card pending when the gate mode flips to enforce still wakes its agent when approved', async () => {
    // HELD was recorded under off/shadow (ASK); the Guard now answers ALLOW for the same request.
    const flipped = guardOf(Outcome.ALLOW);
    const r = await route([decided(APPROVAL, true)], 1, { guard: flipped });
    expect(flipped.proposals).toHaveLength(1);
    expect([...r.tasks]).toEqual([`${REPLY}:${A}`]);
    expect(r.start).toHaveBeenCalledTimes(1);
    expect(r.inputs[0]).toMatchObject({ ownerAgentId: A, taint: ['web'] });
    expect(r.notes).toEqual([]);
  });

  it('a repeated decision or a replayed drain does not wake twice', async () => {
    const twice = [decided(APPROVAL, true), decided(APPROVAL, true, '01ARZ3NDEKTSV4RRFFQ69G5FC1')];
    const r = await route(twice, 2);
    // Only the first pass proposes; later passes find the task and only re-ensure its workflow.
    expect(r.proposals).toHaveLength(1);
    expect(r.tasks.size).toBe(1);
    expect(r.workflowIds.size).toBe(1);
    for (const input of r.inputs) expect(input).toMatchObject({ ownerAgentId: A, taint: ['web'] });
  });

  it('a denial wakes nobody', async () => {
    const r = await route([decided(APPROVAL, false)]);
    expect(r.proposals).toEqual([]);
    expect(r.tasks.size).toBe(0);
    expect(r.start).not.toHaveBeenCalled();
  });

  it('skips a member with no active version with an alert in the room, and the next approval goes on', async () => {
    const C1 = '01ARZ3NDEKTSV4RRFFQ69G5FC1';
    const rows = [decided(APPROVAL, true), decided(APPROVAL_B, true, C1)];
    const r = await routeWithRetryHeld(rows, { noVersionOf: A });
    expect([...r.tasks]).toEqual([`${REPLY}:${B}`]);
    expect(r.alerts).toEqual([
      {
        event: 'agent_wake.event_abandoned',
        fields: expect.objectContaining({
          ...{ code: 'missing_active_version', eventId: REPLY },
          ...{ agentId: A, threadId: ROOM },
        }) as unknown,
      },
    ]);
    expect(r.cursor).toEqual([C1]);
  });

  it('an approval that is not for a held wake wakes nobody', async () => {
    const r = await route([decided(OTHER_APPROVAL, true)]);
    expect(r.proposals).toEqual([]);
    expect(r.start).not.toHaveBeenCalled();
  });

  it('two concurrent decisions for one approval create one task and start one workflow', async () => {
    const f = fakeDeps([]);
    const rows = [decided(APPROVAL, true), decided(APPROVAL, true, '01ARZ3NDEKTSV4RRFFQ69G5FC1')];
    await Promise.all(rows.map((row) => handleApprovalDecided(f.deps, row)));
    expect([...f.tasks]).toEqual([`${REPLY}:${A}`]);
    expect(f.started.size).toBe(1);
    // Both may have asked the Guard (same request id, answered from the one approval).
    expect(new Set(f.proposals.map((p) => p.requestId))).toEqual(
      new Set([deriveRequestId(REPLY, A)]),
    );
  });
});

describe('approving a held return to a direct message', () => {
  it('returns the answer to the sender in its thread and wakes no room member', async () => {
    const r = await route([decided(APPROVAL, true)], 1, { directAsk: true });
    expect(r.messages).toHaveLength(1);
    // INSERT params: id, user, sender, recipient, thread, correlation, in_reply_to, key.
    expect(r.messages[0]?.slice(2, 8)).toEqual([
      ...[SENDER, A, A_THREAD, CORR, ASK],
      deriveRequestId(ASK_EVENT, A),
    ]);
    expect(r.proposals.map((p) => p.requestId)).toEqual([deriveRequestId(ASK_EVENT, A)]);
    expect(r.tasks.size).toBe(0);
    expect(r.start).not.toHaveBeenCalled();
  });

  it('a denial returns nothing', async () => {
    const r = await route([decided(APPROVAL, false)], 1, { directAsk: true });
    expect(r.messages).toEqual([]);
    expect(r.proposals).toEqual([]);
  });
});

describe('approving a held room wake that no longer applies', () => {
  it.each([
    ['the member was removed from the room', { members: [SENDER, B] }],
    ['the room was deleted', { roomGone: true }],
    ['the recipient agent was deleted', { agentGone: true }],
  ] as const)('wakes nobody and asks no Guard when %s', async (_why, opts) => {
    const r = await route([decided(APPROVAL, true)], 1, opts);
    expect(r.proposals).toEqual([]);
    expect(r.tasks.size).toBe(0);
    expect(r.start).not.toHaveBeenCalled();
  });

  it('logs which check failed', async () => {
    const f = fakeDeps([], { members: [SENDER, B] });
    const warn = vi.fn();
    const deps = { ...f.deps, logger: { ...logger, warn } as unknown as typeof logger };
    await handleApprovalDecided(deps, decided(APPROVAL, true));
    expect(warn).toHaveBeenCalledWith(
      { event: 'room.held_wake_stale', eventId: REPLY, recipientAgentId: A, check: 'not_member' },
      'approved wake no longer applies',
    );
  });
});

describe('approving a held room wake: Guard failures', () => {
  const C1 = '01ARZ3NDEKTSV4RRFFQ69G5FC1';

  it('a permanent failure wakes nobody, does not throw, and the next approval is still handled', async () => {
    const guard = guardOf(new ConnectError('bad', Code.InvalidArgument), Outcome.ALLOW);
    const rows = [decided(APPROVAL, true), decided(APPROVAL_B, true, C1)];
    const r = await route(rows, 1, { guard });
    expect(r.proposals.map((p) => p.requestId)).toEqual([
      deriveRequestId(REPLY, A),
      deriveRequestId(REPLY, B),
    ]);
    expect([...r.tasks]).toEqual([`${REPLY}:${B}`]);
    expect(r.start).toHaveBeenCalledTimes(1);
    expect(r.cursor).toEqual([C1]);
  });

  it.each([
    ['Unavailable', new ConnectError('down', Code.Unavailable)],
    ['a code-less connection error', new Error('ECONNREFUSED')],
  ])('a transient failure (%s) throws, so the approval is retried', async (_why, error) => {
    const r = await routeWithRetryHeld([decided(APPROVAL, true)], { guard: guardOf(error) });
    expect(r.proposals).toHaveLength(1);
    expect(r.tasks.size).toBe(0);
    expect(r.cursor).toEqual([]);
    expect(r.notes).toEqual([]);
  });

  it('gives up after the attempt cap: a guard_unavailable note, no wake, the cursor moves on', async () => {
    const down = new ConnectError('down', Code.Unavailable);
    const guard = guardOf(down, down, Outcome.ALLOW);
    const rows = [decided(APPROVAL, true), decided(APPROVAL_B, true, C1)];
    vi.useFakeTimers();
    try {
      const f = fakeDeps(rows, { guard, wakeRetry: { maxAttempts: 2, maxAgeMs: 3_600_000 } });
      const sub = createHeldWakeApprovalSubscriber(f.deps);
      for (let i = 0; i < 2; i += 1) await sub.drain();
      expect(f.notes).toHaveLength(1);
      expect(f.notes[0]).toMatchObject({ reason: 'guard_unavailable', recipientAgentId: A });
      expect(f.notes[0]).not.toHaveProperty('approvalId');
      expect(f.notes[0]).not.toHaveProperty('messageId');
      expect(f.alerts.map((a) => a.event)).toEqual(['agent_wake.event_abandoned']);
      expect([...f.tasks]).toEqual([`${REPLY}:${B}`]);
      expect(f.cursor).toEqual([C1]);
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });
});
