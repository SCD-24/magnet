import { describe, expect, it } from 'vitest';
import type pg from 'pg';
import { listThreadEvents } from './events.js';

const USER = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const THREAD = '01ARZ3NDEKTSV4RRFFQ69G5FAW';
const LIMIT = 50;

function setup(rows: Record<string, unknown>[] = []) {
  const calls: { text: string; values?: unknown[] }[] = [];
  const client = {
    query: (text: string, values?: unknown[]) => {
      calls.push({ text, values });
      return Promise.resolve({ rows: text.includes('event_log.event') ? rows : [], rowCount: 0 });
    },
    release: () => undefined,
  };
  const pool = { connect: () => Promise.resolve(client) } as unknown as pg.Pool;
  return { pool, calls };
}

const row = (id: string, type: string) => ({
  id,
  agent_id: null,
  task_id: null,
  type,
  payload: { threadId: THREAD },
  occurred_at: new Date(0),
  source: 'agent-runtime',
  trust: 'system',
  m_id: null,
  m_thread_id: null,
  m_sender_agent_id: null,
  m_recipient_agent_id: null,
  m_correlation_id: null,
  m_hop: null,
  m_room_id: null,
  m_text: null,
  m_created_at: null,
  m_sender_thread_id: null,
  m_kind: null,
  m_in_reply_to: null,
});

const agentRow = (senderThreadId: string | null) => ({
  ...row('B', 'agent.message'),
  m_id: 'M1',
  m_thread_id: THREAD,
  m_sender_agent_id: 'S',
  m_recipient_agent_id: 'R',
  m_correlation_id: 'C',
  m_hop: 0,
  m_text: 'hi',
  m_created_at: new Date(0),
  m_sender_thread_id: senderThreadId,
});

describe('listThreadEvents', () => {
  it('filters by thread across message, task, dropped, agent and room events', async () => {
    const { pool, calls } = setup();
    await listThreadEvents(pool, USER, THREAD, null, LIMIT);
    const q = calls.find((c) => c.text.includes('event_log.event'));
    expect(q?.values).toEqual([THREAD, null, LIMIT]);
    expect(q?.text).toContain("e.type LIKE 'task.%'");
    expect(q?.text).toContain("'brain.lesson_served'");
    expect(q?.text).toContain("'agent.message.dropped'");
    expect(q?.text).toContain("'agent_wake.event_abandoned'");
    expect(q?.text).toContain("e.type LIKE 'room.%'");
    expect(q?.text).toContain('m.thread_id = $1');
    expect(q?.text).toContain('ORDER BY e.id LIMIT $3');
  });

  it("says how many sub-agents a task event's task has, and nothing when it has none", async () => {
    const rows = [
      { ...row('A', 'task.created'), sub_agent_count: 3 },
      { ...row('B', 'task.created'), sub_agent_count: 0 },
      { ...row('C', 'tool.started'), sub_agent_count: null },
    ];
    const { pool, calls } = setup(rows);
    const items = await listThreadEvents(pool, USER, THREAD, null, LIMIT);
    expect(items.map((i) => ('sub_agents' in i ? i.sub_agents : undefined))).toEqual([
      3,
      undefined,
      undefined,
    ]);
    const q = calls.find((c) => c.text.includes('event_log.event'));
    expect(q?.text).toContain('FROM runtime.sub_agent s');
    expect(q?.text).toContain("'task.created','task.completed','task.failed','task.cancelled'");
    // The brief is the sub-agent's private instruction: the thread query never reads it.
    expect(q?.text).not.toContain('brief');
  });

  it('returns plain events and drops agent.message events without a visible message', async () => {
    const { pool } = setup([row('A', 'task.cancelled'), row('B', 'agent.message')]);
    const items = await listThreadEvents(pool, USER, THREAD, 'Z', LIMIT);
    expect(items.map((i) => i.id)).toEqual(['A']);
  });

  it('passes a brain.lesson_served row through with its payload', async () => {
    const served = {
      ...row('L', 'brain.lesson_served'),
      payload: { threadId: THREAD, stage: 'before_call' },
    };
    const { pool } = setup([served]);
    const items = await listThreadEvents(pool, USER, THREAD, null, LIMIT);
    expect(items).toEqual([
      expect.objectContaining({ id: 'L', type: 'brain.lesson_served', payload: served.payload }),
    ]);
  });

  it('includes sender_thread_id on an agent message when the event payload carries it', async () => {
    const { pool } = setup([agentRow('T-SENDER')]);
    const items = await listThreadEvents(pool, USER, THREAD, null, LIMIT);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ type: 'agent_message', sender_thread_id: 'T-SENDER' });
  });

  it('omits the sender_thread_id key on an agent message when the payload lacks it', async () => {
    const { pool } = setup([agentRow(null)]);
    const items = await listThreadEvents(pool, USER, THREAD, null, LIMIT);
    expect(items).toHaveLength(1);
    expect(items[0]).not.toHaveProperty('sender_thread_id');
  });

  it('selects kind and in_reply_to and requests delegation rows by senderThreadId', async () => {
    const { pool, calls } = setup();
    await listThreadEvents(pool, USER, THREAD, null, LIMIT);
    const q = calls.find((c) => c.text.includes('event_log.event'));
    expect(q?.text).toContain('m.kind AS m_kind');
    expect(q?.text).toContain('m.in_reply_to AS m_in_reply_to');
    expect(q?.text).toContain("m.kind = 'delegation' AND e.payload->>'senderThreadId' = $1");
  });

  it('maps kind and in_reply_to onto the agent message item', async () => {
    const reply = { ...agentRow(null), m_kind: 'delegation_result', m_in_reply_to: 'D1' };
    const { pool } = setup([reply]);
    const items = await listThreadEvents(pool, USER, THREAD, null, LIMIT);
    expect(items[0]).toMatchObject({ kind: 'delegation_result', in_reply_to: 'D1' });
  });

  it('omits kind for an ordinary message and in_reply_to when null', async () => {
    const { pool } = setup([{ ...agentRow(null), m_kind: 'message' }]);
    const items = await listThreadEvents(pool, USER, THREAD, null, LIMIT);
    expect(items[0]).not.toHaveProperty('kind');
    expect(items[0]).not.toHaveProperty('in_reply_to');
  });

  it("asks for a judge-stage block of the thread's own tasks, via the indexed task_id and threadId", async () => {
    const { pool, calls } = setup();
    await listThreadEvents(pool, USER, THREAD, null, LIMIT);
    const q = calls.find((c) => c.text.includes('event_log.event'));
    expect(q?.text).toContain("e.type = 'policy.decision'");
    expect(q?.text).toContain("e.payload->>'outcome' = 'block'");
    expect(q?.text).toContain("e.payload->>'stage' = 'judge'");
    expect(q?.text).toContain("t.type = 'task.created' AND t.payload->>'threadId' = $1");
    expect(q?.text).toContain('e.task_id IN (SELECT t.task_id');
    expect(q?.values).toEqual([THREAD, null, LIMIT]);
  });

  it('passes a judge block through with its payload unchanged, judge_reason included', async () => {
    const payload = {
      decision_id: 'D',
      request_id: 'R',
      outcome: 'block',
      stage: 'judge',
      tool_ref: 'shell.run',
      judge_reason: 'writes outside the workspace',
    };
    const { pool } = setup([{ ...row('J', 'policy.decision'), task_id: 'T', payload }]);
    const items = await listThreadEvents(pool, USER, THREAD, null, LIMIT);
    expect(items).toEqual([expect.objectContaining({ id: 'J', type: 'policy.decision', payload })]);
  });
});
