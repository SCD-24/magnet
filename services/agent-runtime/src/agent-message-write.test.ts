import { Outcome } from '@magnet/guard-proto';
import { agentMessageEventPayloadSchema } from '@magnet/runtime-contracts';
import { describe, expect, it, vi } from 'vitest';
import type pg from 'pg';
import { agentMessageTool, createSendAgentMessage, writeReturnMessage } from './agent-message.js';

const USER = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const TASK = '01ARZ3NDEKTSV4RRFFQ69G5FAW';
const SENDER = '01ARZ3NDEKTSV4RRFFQ69G5FAX';
const RECIPIENT = '01ARZ3NDEKTSV4RRFFQ69G5FAY';
const REQ = '01ARZ3NDEKTSV4RRFFQ69G5FB1';
const CORR = '01ARZ3NDEKTSV4RRFFQ69G5FB2';
const PARENT = '01ARZ3NDEKTSV4RRFFQ69G5FB3';
const THREAD = '01ARZ3NDEKTSV4RRFFQ69G5FB4';
const OTHER = '01ARZ3NDEKTSV4RRFFQ69G5FB7';
const SENDER_THREAD = '01ARZ3NDEKTSV4RRFFQ69G5FB5';
const ID0 = '01ARZ3NDEKTSV4RRFFQ69G5FM0';
const ID1 = '01ARZ3NDEKTSV4RRFFQ69G5FM1';
const TEXT = 'body text';

interface ParentRow {
  sender_agent_id: string;
  recipient_agent_id: string;
  sender_thread_id: string | null;
}

/** Stateful fake pool emulating the tables the writer and the send activity touch. */
function fakeDb(parent: Partial<ParentRow> = {}, archived: string[] = []) {
  const messages: { params: unknown[] }[] = [];
  const events: { params: unknown[] }[] = [];
  const keys = new Map<string, string>();
  const query = vi.fn((sql: string, params: unknown[] = []) => {
    const rows = (r: unknown[]) => Promise.resolve({ rows: r, rowCount: r.length });
    if (sql.includes('FROM runtime.task')) return rows([{ hop: 0, correlation_id: null }]);
    if (sql.includes('count(*)')) return rows([{ n: 0 }]);
    if (sql.includes('FROM runtime.agent_message m')) {
      // By default the parent was sent to SENDER by RECIPIENT, so SENDER's reply goes back to it.
      const row = {
        ...{ thread_id: THREAD, sender_agent_id: RECIPIENT, recipient_agent_id: SENDER },
        sender_thread_id: null,
      };
      return rows(params[0] === PARENT ? [{ ...row, ...parent }] : []);
    }
    if (sql.includes('FROM runtime.thread_state')) {
      return rows(archived.includes(String(params[0])) ? [{ archived_at: new Date() }] : []);
    }
    if (sql.includes('INSERT INTO runtime.agent_message')) {
      const key = `${String(params[1])}|${String(params[2])}|${String(params[7])}`;
      if (keys.has(key)) return rows([]);
      keys.set(key, String(params[0]));
      messages.push({ params });
      return rows([{ id: params[0] }]);
    }
    if (sql.includes('SELECT id FROM runtime.agent_message')) {
      const id = keys.get(`${String(params[0])}|${String(params[1])}|${String(params[2])}`);
      return rows(id === undefined ? [] : [{ id }]);
    }
    if (sql.includes('INSERT INTO event_log.event')) events.push({ params });
    return rows([]);
  });
  const client = { query, release: vi.fn() };
  const pool = { connect: () => Promise.resolve(client) } as unknown as pg.Pool;
  return { pool, messages, events };
}

function setup(parent: Partial<ParentRow> = {}, archived: string[] = []) {
  const db = fakeDb(parent, archived);
  let n = 0;
  const send = createSendAgentMessage({
    pool: db.pool,
    agents: { resolveHandle: () => Promise.resolve({ id: RECIPIENT }) } as never,
    guard: { proposeAction: () => Promise.resolve({ outcome: Outcome.ALLOW } as never) },
    newId: () => `01ARZ3NDEKTSV4RRFFQ69G5FM${n++}`,
  });
  return { ...db, send };
}

const input = (extra: object = {}) => ({
  userId: USER,
  taskId: TASK,
  senderAgentId: SENDER,
  definitionVersion: '3',
  requestId: REQ,
  input: { recipient: '@Researcher', text: TEXT, ...extra },
});

const payloadOf = (s: { events: { params: unknown[] }[] }) =>
  JSON.parse(s.events[0]?.params[4] as string) as Record<string, unknown>;

describe('sender thread and return threading', () => {
  it('records senderThreadId on the event when the send has a thread, omits it otherwise', async () => {
    const withThread = setup();
    await withThread.send({ ...input(), threadId: SENDER_THREAD });
    expect(payloadOf(withThread)).toMatchObject({ senderThreadId: SENDER_THREAD });
    const without = setup();
    await without.send(input());
    expect(payloadOf(without)).not.toHaveProperty('senderThreadId');
    expect(agentMessageEventPayloadSchema.parse(payloadOf(without)).senderThreadId).toBeUndefined();
  });

  it("an explicit reply by the parent's recipient goes to the parent's sender thread", async () => {
    const s = setup({ sender_thread_id: SENDER_THREAD });
    await s.send(input({ in_reply_to: PARENT }));
    expect(s.messages[0]?.params[4]).toBe(SENDER_THREAD);
    expect(payloadOf(s)).toMatchObject({ threadId: SENDER_THREAD });
  });

  it('keeps the parent thread when the parent has no senderThreadId or the replier sent it', async () => {
    const old = setup();
    await old.send(input({ in_reply_to: PARENT }));
    expect(old.messages[0]?.params[4]).toBe(THREAD);
    const own = setup({
      ...{ sender_agent_id: SENDER, recipient_agent_id: RECIPIENT },
      sender_thread_id: SENDER_THREAD,
    });
    await own.send(input({ in_reply_to: PARENT }));
    expect(own.messages[0]?.params[4]).toBe(THREAD);
  });

  it("does not hand a third agent the parent sender's thread (reply to another recipient)", async () => {
    // B (SENDER) answers M1 from A (OTHER, in SENDER_THREAD) but addresses C (RECIPIENT).
    const s = setup({
      ...{ thread_id: ID0, sender_agent_id: OTHER, recipient_agent_id: SENDER },
      sender_thread_id: SENDER_THREAD,
    });
    await s.send(input({ in_reply_to: PARENT }));
    expect(s.messages).toHaveLength(1);
    expect(s.messages[0]?.params[3]).toBe(RECIPIENT);
    expect(s.messages[0]?.params[4]).toBe(ID0);
    expect(payloadOf(s)).toMatchObject({ threadId: ID0 });
    expect(JSON.stringify(payloadOf(s))).not.toContain(SENDER_THREAD);
  });

  it("does not hand a third agent the parent's thread when its sender follows up elsewhere", async () => {
    // A (SENDER) sent M1 to B (OTHER) in THREAD, then replies to C (RECIPIENT).
    const s = setup({ sender_agent_id: SENDER, recipient_agent_id: OTHER });
    await s.send(input({ in_reply_to: PARENT }));
    expect(s.messages[0]?.params[4]).toBe(ID0);
    expect(JSON.stringify(payloadOf(s))).not.toContain(THREAD);
  });

  it('refuses a reply whose thread was archived, and writes nothing (#1214)', async () => {
    const s = setup({ sender_thread_id: SENDER_THREAD }, [SENDER_THREAD]);
    const result = await s.send(input({ in_reply_to: PARENT }));
    expect(result).toMatchObject({ status: 'rejected' });
    expect(JSON.stringify(result)).toContain('archived');
    expect(s.messages).toHaveLength(0);
    expect(s.events).toHaveLength(0);
  });

  it('still sends a reply when only another thread is archived, and a send with no reply', async () => {
    const other = setup({ sender_thread_id: SENDER_THREAD }, [THREAD, OTHER]);
    expect(await other.send(input({ in_reply_to: PARENT }))).toMatchObject({ status: 'sent' });
    const fresh = setup({}, [THREAD, SENDER_THREAD]);
    expect(await fresh.send(input())).toMatchObject({ status: 'sent' });
    expect(fresh.messages).toHaveLength(1);
  });

  it('the tool description no longer says no reply comes', () => {
    expect(agentMessageTool().description).not.toMatch(/do not get a reply/);
    expect(agentMessageTool().description).toContain('comes back to you');
  });
});

describe('writeReturnMessage', () => {
  it('writes one row and event with the given lineage, once per key, without a Guard', async () => {
    const s = setup();
    const args = {
      input: { ...input(), threadId: SENDER_THREAD },
      msg: { text: TEXT, in_reply_to: PARENT },
      recipientId: RECIPIENT,
      priority: 'normal',
      roomId: null,
      ids: { messageId: ID0, eventId: ID1, rootId: CORR },
    };
    const lineage = { threadId: THREAD, correlationId: CORR, hop: 2, inReplyTo: PARENT };
    const first = await writeReturnMessage(s.pool, { args, lineage });
    const again = await writeReturnMessage(s.pool, { args, lineage });
    expect(first).toEqual({ messageId: ID0, duplicate: false });
    expect(again).toEqual({ messageId: ID0, duplicate: true });
    expect(s.messages).toHaveLength(1);
    expect(s.events).toHaveLength(1);
    expect(s.messages[0]?.params.slice(4, 9)).toEqual([THREAD, CORR, PARENT, REQ, 2]);
    expect(payloadOf(s)).toMatchObject({ threadId: THREAD, hop: 2, senderThreadId: SENDER_THREAD });
  });

  it("writes the row's kind, and names it on the event only when it is not 'message'", async () => {
    const plain = setup();
    await plain.send(input());
    expect(plain.messages[0]?.params[14]).toBe('message');
    expect(payloadOf(plain)).not.toHaveProperty('kind');
    const s = setup();
    const args = {
      ...{ input: input(), msg: { text: TEXT }, recipientId: RECIPIENT, priority: 'normal' },
      ...{ roomId: null, ids: { messageId: ID0, eventId: ID1, rootId: ID0 } },
      kind: 'delegation' as const,
    };
    const lineage = { threadId: ID0, correlationId: CORR, hop: 0, inReplyTo: null };
    await writeReturnMessage(s.pool, { args, lineage });
    expect(s.messages[0]?.params[14]).toBe('delegation');
    expect(agentMessageEventPayloadSchema.parse(payloadOf(s)).kind).toBe('delegation');
  });
});
