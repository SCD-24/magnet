import { describe, expect, it } from 'vitest';
import type pg from 'pg';
import { listThreadEvents, listThreadPage } from './events.js';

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

/** What task-created.ts reads for `tasks`: the task.created among `rows`. */
function createdOf(rows: Record<string, unknown>[], tasks: string[]) {
  return rows
    .filter((r) => r.type === 'task.created' && tasks.includes(r.task_id as string))
    .map((r) => ({
      id: r.id,
      task_id: r.task_id,
      thread_id: (r.payload as { threadId?: string }).threadId,
    }));
}

/** A pool whose id functions answer `ids` / `openIds` and whose by-id read answers the requested `rows`. */
function pageSetup(ids: string[], rows: Record<string, unknown>[], openIds: string[] = []) {
  const calls: { text: string; values?: unknown[] }[] = [];
  const answer = (text: string, values: unknown[] = []): Record<string, unknown>[] => {
    if (text.includes('thread_event_ids')) return ids.map((id) => ({ id }));
    if (text.includes('thread_open_task_ids')) return openIds.map((id) => ({ id }));
    if (text.includes('unnest')) return createdOf(rows, values[0] as string[]);
    if (!text.includes('event_log.event')) return [];
    const wanted = values[1] as string[];
    return rows.filter((r) => wanted.includes(r.id as string));
  };
  const client = {
    query: (text: string, values?: unknown[]) => {
      calls.push({ text, values });
      return Promise.resolve({ rows: answer(text, values), rowCount: 0 });
    },
    release: () => undefined,
  };
  const pool = { connect: () => Promise.resolve(client) } as unknown as pg.Pool;
  return { pool, calls };
}

const PAGE_CAP = 500;

describe('listThreadPage', () => {
  // Newest first, as event_log.thread_event_ids answers; C is an agent.message candidate whose
  // message row is not visible, so the by-id read leaves it out.
  const ids = ['E', 'D', 'C', 'B', 'A'];
  const rows = [
    row('A', 'message.received'),
    row('B', 'agent.reply'),
    row('D', 'task.started'),
    row('E', 'message.received'),
  ];

  it('returns every event from the n-th visible anchor to the cursor, oldest first', async () => {
    const { pool, calls } = pageSetup(ids, rows);
    const page = await listThreadPage(pool, USER, THREAD, 'F', 2);
    expect(page).toEqual({ events: page.events, prevBefore: 'B', endedTasks: [] });
    expect(page.events.map((i) => i.id)).toEqual(['B', 'D', 'E']);
    const lookup = calls.find((c) => c.text.includes('thread_event_ids'));
    expect(lookup?.values).toEqual([THREAD, 'F', PAGE_CAP]);
    const read = calls.find((c) => c.text.includes('ANY($2::text[])'));
    expect(read?.text).toContain('m.thread_id = $1');
    expect(read?.text).toContain("m.kind = 'delegation' AND e.payload->>'senderThreadId' = $1");
    expect(read?.values).toEqual([THREAD, ids]);
  });

  it('ends at the start of the thread with prevBefore null, never on a hidden id', async () => {
    const all = await listThreadPage(pageSetup(ids, rows).pool, USER, THREAD, 'F', 5);
    expect(all.events.map((i) => i.id)).toEqual(['A', 'B', 'D', 'E']);
    expect(all.prevBefore).toBeNull();
    const hiddenOnly = await listThreadPage(pageSetup(['C'], []).pool, USER, THREAD, 'D', 1);
    expect(hiddenOnly).toEqual({ events: [], prevBefore: null, endedTasks: [] });
  });

  it('keeps going below a full page of ids, even when none of them is shown', async () => {
    const full = Array.from({ length: PAGE_CAP }, (_, i) => String(PAGE_CAP - i).padStart(4, '0'));
    const page = await listThreadPage(pageSetup(full, []).pool, USER, THREAD, 'Z', 1);
    expect(page).toEqual({ events: [], prevBefore: '0001', endedTasks: [] });
  });

  it('lists the open tasks older than the latest page, and only on the latest page', async () => {
    const task = { ...row('0', 'task.created'), task_id: 'T' };
    const { pool, calls } = pageSetup(ids, [...rows, task], ['0']);
    const latest = await listThreadPage(pool, USER, THREAD, null, 1);
    expect(latest.events.map((i) => i.id)).toEqual(['E']);
    expect(latest.openTasks?.map((t) => t.id)).toEqual(['0']);
    const open = calls.find((c) => c.text.includes('thread_open_task_ids'));
    expect(open?.values).toEqual([THREAD, 'E', PAGE_CAP]);
    const older = await listThreadPage(pageSetup(ids, rows, ['0']).pool, USER, THREAD, 'E', 1);
    expect(older).not.toHaveProperty('openTasks');
  });

  it('adds the task.created, older than the page, of each task the page ends; on every page', async () => {
    const task = (id: string, type: string, taskId: string, threadId = THREAD) => ({
      ...row(id, type),
      task_id: taskId,
      payload: { threadId, taskId },
    });
    // F fails in the page but began before it; G ends before it (only its feedback is in the
    // page); H began in the page; K is another thread's task.
    const all = [
      task('1', 'task.created', 'F'),
      task('2', 'task.created', 'G'),
      task('3', 'task.completed', 'G'),
      task('4', 'task.created', 'K', 'OTHER'),
      row('A', 'message.received'),
      task('B', 'task.created', 'H'),
      task('C', 'task.feedback', 'G'),
      task('D', 'task.failed', 'F'),
      task('E', 'task.completed', 'H'),
      task('G', 'task.cancelled', 'K'),
    ];
    const ids = ['G', 'E', 'D', 'C', 'B', 'A'];
    for (const before of [null, 'Z']) {
      const { pool, calls } = pageSetup(ids, all);
      const page = await listThreadPage(pool, USER, THREAD, before, 1);
      expect(page.events.map((i) => i.id)).toEqual(['A', 'B', 'C', 'D', 'E', 'G']);
      expect(page.endedTasks.map((t) => t.id)).toEqual(['1']);
      const lookup = calls.find((c) => c.text.includes('unnest'));
      expect(new Set(lookup?.values?.[0] as string[])).toEqual(new Set(['F', 'H', 'K']));
    }
  });
});
