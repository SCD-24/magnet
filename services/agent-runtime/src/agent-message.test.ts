import { createHash } from 'node:crypto';
import { Code, ConnectError } from '@connectrpc/connect';
import { ActionKind, Outcome } from '@magnet/guard-proto';
import type { ActionOutcome } from '@magnet/guard-proto';
import {
  AGENT_MESSAGE_TOOL_REF,
  DEFAULT_AGENT_MESSAGE_LIMITS,
  EVENT_TYPES,
  agentMessageDroppedPayloadSchema,
} from '@magnet/runtime-contracts';
import type { AgentMessageLimits, SendAgentMessageInput } from '@magnet/runtime-contracts';
import { describe, expect, it, vi } from 'vitest';
import type pg from 'pg';
import { createSendAgentMessage } from './agent-message.js';
import type { MessageProposal } from './agent-message.js';

const USER = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const TASK = '01ARZ3NDEKTSV4RRFFQ69G5FAW';
const SENDER = '01ARZ3NDEKTSV4RRFFQ69G5FAX';
const RECIPIENT = '01ARZ3NDEKTSV4RRFFQ69G5FAY';
const REQ = '01ARZ3NDEKTSV4RRFFQ69G5FB1';
const CORR = '01ARZ3NDEKTSV4RRFFQ69G5FB2';
const PARENT = '01ARZ3NDEKTSV4RRFFQ69G5FB3';
const THREAD = '01ARZ3NDEKTSV4RRFFQ69G5FB4';
const ASKER_THREAD = '01ARZ3NDEKTSV4RRFFQ69G5FB5';
const ANSWERER_THREAD = '01ARZ3NDEKTSV4RRFFQ69G5FB6';
const PARTIES = { sender_agent_id: RECIPIENT, recipient_agent_id: SENDER }; // of PARENT
const ID0 = '01ARZ3NDEKTSV4RRFFQ69G5FM0';
const ID1 = '01ARZ3NDEKTSV4RRFFQ69G5FM1';
const TEXT = 'SECRET-BODY-do not leak';
interface TaskRow {
  hop: number;
  correlation_id: string | null;
}

/** Stateful fake pool emulating the tables the activity touches. */
function fakeDb(
  task: TaskRow | null = { hop: 0, correlation_id: null },
  counts: { task: number; user: number } = { task: 0, user: 0 },
  parent: Record<string, string | null> = { thread_id: THREAD },
) {
  const messages: { params: unknown[] }[] = [];
  const events: { params: unknown[] }[] = [];
  const keys = new Map<string, string>();
  const query = vi.fn((sql: string, params: unknown[] = []) => {
    if (sql.includes('FROM runtime.task')) {
      return Promise.resolve({ rows: task === null ? [] : [task], rowCount: 1 });
    }
    if (sql.includes('count(*)')) {
      const n = sql.includes('sender_task_id') ? counts.task : counts.user;
      return Promise.resolve({ rows: [{ n }], rowCount: 1 });
    }
    if (sql.includes('FROM runtime.agent_message m')) {
      const rows = params[0] === PARENT ? [{ ...PARTIES, ...parent }] : [];
      return Promise.resolve({ rows, rowCount: rows.length });
    }
    if (sql.includes('INSERT INTO runtime.agent_message')) {
      const key = `${String(params[1])}|${String(params[2])}|${String(params[7])}`;
      if (keys.has(key)) return Promise.resolve({ rows: [], rowCount: 0 });
      keys.set(key, String(params[0]));
      messages.push({ params });
      return Promise.resolve({ rows: [{ id: params[0] }], rowCount: 1 });
    }
    if (sql.includes('SELECT id FROM runtime.agent_message')) {
      const id = keys.get(`${String(params[0])}|${String(params[1])}|${String(params[2])}`);
      return Promise.resolve({ rows: id === undefined ? [] : [{ id }], rowCount: 1 });
    }
    if (sql.includes('INSERT INTO event_log.event')) {
      events.push({ params });
      return Promise.resolve({ rows: [], rowCount: 1 });
    }
    return Promise.resolve({ rows: [], rowCount: 0 });
  });
  const client = { query, release: vi.fn() };
  const pool = { connect: () => Promise.resolve(client) } as unknown as pg.Pool;
  return { pool, messages, events };
}

const outcome = (o: Partial<ActionOutcome> & { outcome: Outcome }): ActionOutcome =>
  ({ approvalId: '', reason: '', result: new Uint8Array(), ...o }) as ActionOutcome;

function setup(opts: {
  task?: TaskRow | null;
  outcomes?: ActionOutcome[];
  resolve?: () => unknown;
  counts?: { task: number; user: number };
  /** The parent message row (thread_id, agent ids, sender_thread_id) for PARENT. */
  parent?: Record<string, string | null>;
  limits?: AgentMessageLimits;
  /** Makes the Guard reject every proposal with this error. */
  guardError?: Error;
}) {
  const db = fakeDb(opts.task, opts.counts, opts.parent);
  const logger = { warn: vi.fn() };
  const alerts: { event: string; fields: Record<string, unknown> }[] = [];
  const proposals: MessageProposal[] = [];
  const outs = opts.outcomes ?? [outcome({ outcome: Outcome.ALLOW })];
  let g = 0;
  let n = 0;
  const resolveHandle = vi.fn(
    opts.resolve ?? (() => Promise.resolve({ id: RECIPIENT })),
  ) as unknown as (r: { userId: string; handle: string }) => Promise<{ id: string }>;
  const send = createSendAgentMessage({
    pool: db.pool,
    agents: { resolveHandle },
    guard: {
      proposeAction: (p) => {
        proposals.push(p);
        if (opts.guardError !== undefined) return Promise.reject(opts.guardError);
        return Promise.resolve(outs[Math.min(g++, outs.length - 1)] as ActionOutcome);
      },
    },
    newId: () => `01ARZ3NDEKTSV4RRFFQ69G5FM${n++}`,
    logger,
    alerts: {
      record: (event: string, fields: Record<string, unknown>) =>
        void alerts.push({ event, fields }),
    },
    ...(opts.limits === undefined ? {} : { limits: opts.limits }),
  });
  return { ...db, proposals, send, resolveHandle, logger, alerts };
}

const input = (extra: object = {}, requestId = REQ): SendAgentMessageInput => ({
  userId: USER,
  taskId: TASK,
  senderAgentId: SENDER,
  definitionVersion: '3',
  requestId,
  input: { recipient: '@Researcher', text: TEXT, ...extra },
});

describe('sendAgentMessage allowed', () => {
  it('writes one message row and one untrusted agent.message event', async () => {
    const s = setup({});
    const res = await s.send(input());
    expect(res).toEqual({ status: 'sent', messageId: ID0, duplicate: false });
    expect(s.resolveHandle).toHaveBeenCalledWith({ userId: USER, handle: 'researcher' });
    expect(s.messages).toHaveLength(1);
    expect(s.events).toHaveLength(1);
    const p = s.messages[0]?.params;
    // id, user, sender, recipient, thread, correlation, in_reply_to, key, hop, task, text, prio,
    // event, room (null for a direct message), kind
    expect(p).toEqual([
      ...[ID0, USER, SENDER, RECIPIENT, ID0, ID0, null],
      ...[REQ, 0, TASK, TEXT, 'normal', ID1, null, 'message'],
    ]);
    const e = s.events[0]?.params ?? [];
    expect(e.slice(0, 4)).toEqual([ID1, SENDER, TASK, EVENT_TYPES.agentMessage]);
    expect(e.slice(5)).toEqual([USER, `agent:${SENDER}`, 'untrusted']);
    const payload = JSON.parse(e[4] as string) as Record<string, unknown>;
    expect(payload).toMatchObject({ messageId: ID0, hop: 0, recipientAgentId: RECIPIENT });
    expect(JSON.stringify(payload)).not.toContain(TEXT);
  });

  it('continues the lineage: hop+1, task correlation id, reply thread', async () => {
    const s = setup({ task: { hop: 2, correlation_id: CORR } });
    await s.send(input({ in_reply_to: PARENT, priority: 'high' }));
    const p = s.messages[0]?.params;
    expect(p?.[4]).toBe(THREAD);
    expect(p?.[5]).toBe(CORR);
    expect(p?.[6]).toBe(PARENT);
    expect(p?.[8]).toBe(3);
    expect(p?.[11]).toBe('high');
    const payload = JSON.parse(s.events[0]?.params[4] as string) as Record<string, unknown>;
    expect(payload).toMatchObject({ hop: 3, threadId: THREAD, inReplyTo: PARENT });
  });

  it('routes a reply to a returned answer to the answering task thread', async () => {
    // A return row sits in the asker's thread, stamped with the answerer's thread.
    const parent = { thread_id: ASKER_THREAD, sender_thread_id: ANSWERER_THREAD };
    const s = setup({ parent });
    await s.send(input({ in_reply_to: PARENT }));
    expect(s.messages[0]?.params[4]).toBe(ANSWERER_THREAD);
    const payload = JSON.parse(s.events[0]?.params[4] as string) as Record<string, unknown>;
    expect(payload).toMatchObject({ threadId: ANSWERER_THREAD, inReplyTo: PARENT });
  });

  it('rejects an unknown in_reply_to or task without writing', async () => {
    const s = setup({});
    const bad = await s.send(input({ in_reply_to: CORR }));
    expect(bad).toMatchObject({ status: 'rejected' });
    expect(s.messages).toHaveLength(0);
    expect(s.proposals).toHaveLength(0);
    const noTask = setup({ task: null });
    expect(await noTask.send(input())).toMatchObject({ status: 'rejected' });
    expect(noTask.messages).toHaveLength(0);
    expect(noTask.proposals).toHaveLength(0);
  });

  it('retry with the same requestId returns the first id and writes nothing more', async () => {
    const s = setup({});
    const first = await s.send(input());
    const again = await s.send(input());
    expect(first).toEqual({ status: 'sent', messageId: ID0, duplicate: false });
    expect(again).toEqual({ status: 'sent', messageId: ID0, duplicate: true });
    expect(s.messages).toHaveLength(1);
    expect(s.events).toHaveLength(1);
  });
});

describe('sendAgentMessage guard arguments', () => {
  it('carries only recipient, in_reply_to, priority and the text hash (JCS)', async () => {
    const s = setup({});
    await s.send(input({ in_reply_to: PARENT }));
    const p = s.proposals[0];
    const raw = new TextDecoder().decode(p?.arguments);
    const hash = createHash('sha256').update(TEXT, 'utf8').digest('hex');
    expect(raw).toBe(
      `{"in_reply_to":"${PARENT}","priority":"normal","recipient_agent_id":"${RECIPIENT}",` +
        `"text_sha256":"${hash}"}`,
    );
    expect(Object.keys(JSON.parse(raw) as object)).toEqual([
      'in_reply_to',
      'priority',
      'recipient_agent_id',
      'text_sha256',
    ]);
    expect(raw).not.toContain(TEXT);
    expect(p).toMatchObject({
      requestId: REQ,
      taskId: TASK,
      agentId: SENDER,
      definitionVersion: '3',
      kind: ActionKind.MESSAGE,
      toolRef: AGENT_MESSAGE_TOOL_REF,
      destination: `agent:${RECIPIENT}`,
    });
    expect(p?.justification).toBe('');
  });

  it('uses null in_reply_to when absent', async () => {
    const s = setup({});
    await s.send(input());
    const raw = new TextDecoder().decode(s.proposals[0]?.arguments);
    expect(raw).toContain('"in_reply_to":null');
  });
});

describe('sendAgentMessage blocked', () => {
  it.each([['guard DENY (other user, self)', outcome({ outcome: Outcome.DENY, reason: 'nope' })]])(
    '%s => rejected, nothing written',
    async (_n, out) => {
      const s = setup({ outcomes: [out] });
      const res = await s.send(input());
      expect(res.status).toBe('rejected');
      expect(JSON.stringify(res)).toContain('nope');
      expect(s.messages).toHaveLength(0);
      expect(s.events).toHaveLength(0);
    },
  );

  it('unknown handle (registry NotFound) => rejected, guard not asked', async () => {
    const s = setup({ resolve: () => Promise.reject(new ConnectError('x', Code.NotFound)) });
    const res = await s.send(input());
    expect(res).toEqual({ status: 'rejected', error: 'unknown recipient agent' });
    expect(s.proposals).toHaveLength(0);
    expect(s.messages).toHaveLength(0);
    expect(s.events).toHaveLength(0);
  });

  it('self-send (handle resolves to the sender) => rejected before the Guard, nothing written', async () => {
    const s = setup({ resolve: () => Promise.resolve({ id: SENDER }) });
    const res = await s.send(input());
    expect(res).toEqual({ status: 'rejected', error: 'cannot send a message to yourself' });
    expect(s.proposals).toHaveLength(0);
    expect(s.messages).toHaveLength(0);
    expect(s.events).toHaveLength(0);
  });

  it('propagates non-NotFound registry errors', async () => {
    const s = setup({ resolve: () => Promise.reject(new ConnectError('down', Code.Unavailable)) });
    await expect(s.send(input())).rejects.toThrow('down');
  });

  it('invalid tool input => rejected without any lookup', async () => {
    const s = setup({});
    const res = await s.send({ ...input(), input: { recipient: '', text: '' } });
    expect(res.status).toBe('rejected');
    expect(s.resolveHandle).not.toHaveBeenCalled();
    expect(s.proposals).toHaveLength(0);
  });
});

describe('sendAgentMessage approval', () => {
  it('ASK => awaiting_approval, then sends exactly once after approval', async () => {
    const s = setup({
      outcomes: [
        outcome({ outcome: Outcome.ASK, approvalId: 'ap1' }),
        outcome({ outcome: Outcome.ALLOW }),
      ],
    });
    const first = await s.send(input());
    expect(first).toEqual({ status: 'awaiting_approval', approvalId: 'ap1' });
    expect(s.messages).toHaveLength(0);
    expect(s.events).toHaveLength(0);
    const second = await s.send(input());
    expect(second).toMatchObject({ status: 'sent', duplicate: false });
    expect(s.proposals.map((p) => p.requestId)).toEqual([REQ, REQ]);
    expect(s.messages).toHaveLength(1);
    expect(s.events).toHaveLength(1);
  });

  it('alerts when the Guard refuses the runtime credential, never with message text', async () => {
    const guardError = new ConnectError('no', Code.Unauthenticated);
    const s = setup({ guardError });
    await s.send(input()).catch(() => undefined);
    const unauth = s.alerts.filter((a) => a.event === 'agent_wake.guard_unauthenticated');
    expect(unauth.map((a) => a.fields['code'])).toEqual(['Unauthenticated']);
    expect(JSON.stringify(s.alerts)).not.toContain(TEXT);
    expect(s.messages).toHaveLength(0);
  });

  it('ASK without an approval id => rejected', async () => {
    const s = setup({ outcomes: [outcome({ outcome: Outcome.ASK })] });
    expect(await s.send(input())).toEqual({ status: 'rejected', error: 'approval unavailable' });
    expect(s.messages).toHaveLength(0);
  });
});

/** The agent.message.dropped event written by the fake db, parsed. */
function droppedOf(s: { events: { params: unknown[] }[] }) {
  const params = s.events[0]?.params ?? [];
  expect(params[3]).toBe(EVENT_TYPES.agentMessageDropped);
  expect(params.slice(5)).toEqual([USER, 'agent-runtime', 'system']);
  return agentMessageDroppedPayloadSchema.parse(JSON.parse(params[4] as string));
}

describe('sendAgentMessage caps', () => {
  const { maxHops, maxFanOutPerTask, maxPerUserPerHour } = DEFAULT_AGENT_MESSAGE_LIMITS;

  it('refuses a tainted send over the hop limit before the Guard, writing only a dropped event', async () => {
    const s = setup({ task: { hop: maxHops, correlation_id: CORR } });
    const res = await s.send({ ...input(), taint: ['web'] });
    expect(res).toEqual({
      status: 'rejected',
      error: `hop_limit: agent message limit of ${String(maxHops)} reached`,
    });
    expect(s.proposals).toHaveLength(0);
    expect(s.messages).toHaveLength(0);
    expect(s.events).toHaveLength(1);
    expect(droppedOf(s)).toEqual({
      reason: 'hop_limit',
      stage: 'send',
      userId: USER,
      senderAgentId: SENDER,
      recipientAgentId: RECIPIENT,
      senderTaskId: TASK,
      correlationId: CORR,
      hop: maxHops + 1,
      limit: maxHops,
    });
    expect(s.logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'agent_message.capped', reason: 'hop_limit' }),
      expect.any(String),
    );
    expect(JSON.stringify(s.events)).not.toContain(TEXT);
  });

  it('allows the last hop under the limit', async () => {
    const s = setup({ task: { hop: maxHops - 1, correlation_id: CORR } });
    expect(await s.send(input())).toMatchObject({ status: 'sent', duplicate: false });
    expect(s.messages[0]?.params[8]).toBe(maxHops);
  });

  it('honours configured limits', async () => {
    const limits = { ...DEFAULT_AGENT_MESSAGE_LIMITS, maxHops: 1 };
    const s = setup({ task: { hop: 1, correlation_id: CORR }, limits });
    expect(await s.send(input())).toMatchObject({ status: 'rejected' });
    expect(droppedOf(s)).toMatchObject({ reason: 'hop_limit', limit: 1 });
  });

  it('refuses the send past the per-task fan-out cap, with a dropped event and no row', async () => {
    const s = setup({ counts: { task: maxFanOutPerTask, user: 0 } });
    const res = await s.send(input());
    expect(res).toEqual({
      status: 'rejected',
      error: `fanout_limit: agent message limit of ${String(maxFanOutPerTask)} reached`,
    });
    expect(s.messages).toHaveLength(0);
    expect(s.events).toHaveLength(1);
    expect(droppedOf(s)).toMatchObject({ reason: 'fanout_limit', stage: 'send', hop: 0 });
    expect(s.logger.warn).toHaveBeenCalledTimes(1);
  });

  it('sends while still under the fan-out cap', async () => {
    const s = setup({ counts: { task: maxFanOutPerTask - 1, user: 0 } });
    expect(await s.send(input())).toMatchObject({ status: 'sent' });
    expect(s.logger.warn).not.toHaveBeenCalled();
  });

  it('refuses the send past the per-user hourly cap', async () => {
    const s = setup({ counts: { task: 0, user: maxPerUserPerHour } });
    const res = await s.send(input());
    expect(res).toMatchObject({ status: 'rejected' });
    expect(JSON.stringify(res)).toContain('rate_limit');
    expect(s.messages).toHaveLength(0);
    expect(droppedOf(s)).toMatchObject({ reason: 'rate_limit', limit: maxPerUserPerHour });
  });
});
