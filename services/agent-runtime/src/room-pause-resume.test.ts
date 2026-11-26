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
import { createHeldWakeApprovalSubscriber } from './held-wake-approval-subscriber.js';
import { handlePauseResumed } from './room-pause-resume.js';

const USER = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const ROOM = '01ARZ3NDEKTSV4RRFFQ69G5FAW';
const REPLY = '01ARZ3NDEKTSV4RRFFQ69G5FAY';
const TASK = '01ARZ3NDEKTSV4RRFFQ69G5FAZ';
const CORR = '01ARZ3NDEKTSV4RRFFQ69G5FB0';
const SENDER = '01ARZ3NDEKTSV4RRFFQ69G5FB1';
const A = '01ARZ3NDEKTSV4RRFFQ69G5FB2';
const B = '01ARZ3NDEKTSV4RRFFQ69G5FB3';
const C = '01ARZ3NDEKTSV4RRFFQ69G5FB6';
const APPROVAL = '01ARZ3NDEKTSV4RRFFQ69G5FB4';
const RESUME = '01ARZ3NDEKTSV4RRFFQ69G5FC0';
const DECISION = '01ARZ3NDEKTSV4RRFFQ69G5FC1';
const SENDER_VERSION = 7;
const logger = createLogger('test', 'silent');

/** The room.pause_resumed row platform-api records: A and B held at the hop limit, C left. */
const RESUME_ROW = {
  ...{ id: RESUME, user_id: USER, type: 'room.pause_resumed' },
  payload: {
    ...{ roomId: ROOM, threadId: ROOM, correlationId: CORR },
    ...{ resumedAgentIds: [A, B], skippedAgentIds: [C] },
  },
};

const decided = (approved: boolean) => ({
  ...{ id: DECISION, user_id: USER, type: 'approval.decided' },
  payload: { approval_id: APPROVAL, approved, decided_by: USER, request_id: 'RQ' },
});

/** A fake Guard answering each proposal with the next of `results` (the last repeats). */
function guardOf(...results: (Outcome | Error)[]) {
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

interface FakeOpts {
  /** Room members now (default SENDER, A and B). */
  members?: readonly string[];
  archived?: boolean;
  /** The agents the chain's hop_limit drop rows name (default A and B). */
  held?: readonly string[];
  taint?: string[];
  guard?: ReturnType<typeof guardOf>;
}

type Row = { id: string; user_id: string; type: string; payload: unknown };
type Note = Record<string, unknown>;
type Task = { agentId: string; hop: number; correlationId: string; requestedBy: string };

/** A fake event log, room and task table; tasks insert ON CONFLICT DO NOTHING. */
function fakeDeps(events: Row[], opts: FakeOpts = {}) {
  const tasks = new Map<string, Task>();
  const notes: Note[] = [];
  const replyPayload = {
    ...{ taskId: TASK, threadId: ROOM, agentId: SENDER, text: 'over to @a and @b' },
    ...(opts.taint === undefined ? {} : { taint: opts.taint }),
  };
  const run = (sql: string, params: unknown[] = []): Promise<unknown> => {
    if (sql.includes('$1::text IS NULL')) return Promise.resolve({ rows: events });
    if (sql.includes("d.payload->>'reason' = 'hop_limit'")) {
      const held = (opts.held ?? [A, B]).includes(String(params[3])) && params[2] === CORR;
      const reply = { id: REPLY, user_id: USER, payload: replyPayload };
      return Promise.resolve({ rows: held ? [reply] : [] });
    }
    if (sql.includes("payload->>'approvalId'")) {
      return Promise.resolve({
        rows: notes.filter((n) => n['approvalId'] === params[1]).map((payload) => ({ payload })),
      });
    }
    if (sql.startsWith('SELECT id, user_id, payload, type') && params[0] === RESUME) {
      return Promise.resolve({ rows: [RESUME_ROW] });
    }
    if (sql.includes('FROM runtime.room_member')) {
      const ids = opts.members ?? [SENDER, A, B];
      return Promise.resolve({ rows: ids.map((agent_id) => ({ agent_id, wake: 'mention' })) });
    }
    if (sql.includes('FROM runtime.room WHERE')) {
      const row = { lead_agent_id: null, archived_at: opts.archived === true ? 'now' : null };
      return Promise.resolve({ rows: [row] });
    }
    if (
      !sql.startsWith('INSERT INTO runtime.task') &&
      sql.includes('FROM runtime.task') &&
      sql.includes('hop, correlation_id')
    ) {
      const parent = { hop: 9, correlation_id: CORR, definition_version: SENDER_VERSION };
      return Promise.resolve({ rows: params[0] === TASK ? [parent] : [] });
    }
    if (
      sql.startsWith('SELECT 1 FROM runtime.task') ||
      sql.startsWith('SELECT id, unattended FROM runtime.task')
    ) {
      const key = `${String(params[0])}:${String(params[1])}`;
      return Promise.resolve({ rows: tasks.has(key) ? [{ id: TASK }] : [] });
    }
    if (sql.startsWith('SELECT 1 FROM event_log.event')) {
      const dup = notes.some(
        (n) => n['messageId'] === params[1] && n['recipientAgentId'] === params[2],
      );
      return Promise.resolve({ rows: dup ? [{}] : [] });
    }
    if (sql.startsWith('INSERT INTO event_log.event') && params[3] === 'agent.message.dropped') {
      notes.push(JSON.parse(params[4] as string) as Note);
    }
    if (sql.includes('count(*)')) return Promise.resolve({ rows: [{ n: 0 }] });
    if (sql.startsWith('INSERT INTO runtime.task')) {
      const key = `${String(params[5])}:${String(params[1])}`;
      if (tasks.has(key)) return Promise.resolve({ rows: [] });
      const [agentId, requestedBy, hop, correlationId] = [1, 6, 7, 8].map((i) => params[i]);
      tasks.set(key, { agentId, requestedBy, hop, correlationId } as Task);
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
      return Promise.reject(new WorkflowExecutionAlreadyStartedError('dup', o.workflowId, 'x'));
    }
    started.add(o.workflowId);
    return Promise.resolve({});
  });
  const getAgent = vi.fn((r: { agentId: string }) =>
    Promise.resolve({ id: r.agentId, definitionVersion: '4' }),
  );
  const g = opts.guard ?? guardOf(Outcome.ALLOW);
  const warn = vi.fn();
  const deps = {
    pool,
    listenClientFactory: () => Promise.reject(new Error('unused')),
    agents: { getAgent, resolveHandle: vi.fn(), getDefaultAgent: vi.fn() },
    temporal: { workflow: { start } },
    logger: { ...logger, warn } as unknown as typeof logger,
    newId: () => TASK,
    guard: g.guard,
  };
  const inputs = () =>
    (start.mock.calls as unknown as [string, { args: [ChannelTaskInput] }][]).map(
      (c) => c[1].args[0],
    );
  return { deps, tasks, notes, start, warn, inputs, proposals: g.proposals };
}

/** Drain the subscriber `drains` times over `events`. */
async function route(events: Row[], opts: FakeOpts = {}, drains = 1) {
  const f = fakeDeps(events, opts);
  const sub = createHeldWakeApprovalSubscriber(f.deps);
  for (let i = 0; i < drains; i += 1) await sub.drain();
  return f;
}

describe('resuming a room pause', () => {
  it('wakes exactly the resumed agents, never the skipped ones', async () => {
    // C is still a held member here, so only the payload's split keeps it asleep.
    const r = await route([RESUME_ROW], { members: [SENDER, A, B, C], held: [A, B, C] });
    expect([...r.tasks.keys()].sort()).toEqual([`${RESUME}:${A}`, `${RESUME}:${B}`]);
    expect(r.start).toHaveBeenCalledTimes(2);
  });

  it('starts a new chain at hop 0 under the resume event id, still requested by the sender', async () => {
    const r = await route([RESUME_ROW], { taint: ['web'] });
    for (const agentId of [A, B]) {
      expect(r.tasks.get(`${RESUME}:${agentId}`)).toEqual({
        ...{ agentId, hop: 0, correlationId: RESUME },
        requestedBy: `agent:${SENDER}`,
      });
    }
    expect(r.proposals.map((p) => p.requestId).sort()).toEqual(
      [deriveRequestId(RESUME, A), deriveRequestId(RESUME, B)].sort(),
    );
    expect(r.proposals[0]).toMatchObject({ taskId: TASK, agentId: SENDER, taint: ['web'] });
    expect(r.inputs()[0]).toMatchObject({ sourceEventId: RESUME, taint: ['web'] });
    expect(r.inputs()[0]?.userText).toContain('<untrusted_agent_message');
  });

  it('a replayed event does not wake twice and asks the Guard once per agent', async () => {
    const r = await route([RESUME_ROW, RESUME_ROW], {}, 2);
    expect(r.tasks.size).toBe(2);
    expect(r.proposals).toHaveLength(2);
  });

  it.each([
    ['the member was removed between click and wake', { members: [SENDER, B] }, 'not_member'],
    ['the room was archived', { archived: true }, 'room_archived'],
    ['the mentioning reply is not found', { held: [B] }, 'reply_not_found'],
  ] as const)('skips and logs A when %s', async (_why, opts, check) => {
    const f = fakeDeps([], opts);
    await handlePauseResumed(f.deps, RESUME_ROW);
    expect(f.tasks.has(`${RESUME}:${A}`)).toBe(false);
    expect(f.proposals.map((p) => p.destination)).not.toContain(`agent:${A}`);
    expect(f.warn).toHaveBeenCalledWith(
      { event: 'room.pause_resume_skipped', eventId: RESUME, recipientAgentId: A, check },
      'resumed agent not woken',
    );
  });
});

describe('resuming a room pause: the Policy Guard', () => {
  it('holds a tainted reply on ASK, and its approval then wakes the agent once', async () => {
    const events: Row[] = [];
    const f = fakeDeps(events, {
      taint: ['web'],
      guard: guardOf(Outcome.ASK, Outcome.ASK, Outcome.ALLOW),
    });
    await handlePauseResumed(f.deps, RESUME_ROW);
    expect(f.tasks.size).toBe(0);
    const held = f.notes.map((n) => [n['reason'], n['recipientAgentId'], n['messageId']]);
    expect(held).toEqual(
      expect.arrayContaining([
        ['taint_held', A, RESUME],
        ['taint_held', B, RESUME],
      ]),
    );
    expect(f.notes[0]).toMatchObject({ approvalId: APPROVAL, correlationId: RESUME, hop: 0 });
    // Every fake hold names APPROVAL: keep only A's, so granting it is the approval of A's wake.
    f.notes.splice(0, f.notes.length, ...f.notes.filter((n) => n['recipientAgentId'] === A));
    events.push(decided(true));
    await createHeldWakeApprovalSubscriber(f.deps).drain();
    expect([...f.tasks.keys()]).toEqual([`${RESUME}:${A}`]);
    expect(f.proposals.at(-1)).toMatchObject({
      requestId: deriveRequestId(RESUME, A),
      taint: ['web'],
    });
    expect(f.inputs()).toEqual([expect.objectContaining({ ownerAgentId: A, taint: ['web'] })]);
  });

  it('a permanent Guard failure wakes nobody and does not throw', async () => {
    const guard = guardOf(new ConnectError('bad', Code.InvalidArgument));
    const r = await route([RESUME_ROW], { guard });
    expect(r.tasks.size).toBe(0);
    expect(r.start).not.toHaveBeenCalled();
    expect(r.notes.map((n) => n['reason'])).toEqual(['guard_denied', 'guard_denied']);
  });
});
