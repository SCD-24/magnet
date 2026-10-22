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
});

describe('listThreadEvents', () => {
  it('filters by thread across message, task, dropped, agent and room events', async () => {
    const { pool, calls } = setup();
    await listThreadEvents(pool, USER, THREAD, null, LIMIT);
    const q = calls.find((c) => c.text.includes('event_log.event'));
    expect(q?.values).toEqual([THREAD, null, LIMIT]);
    expect(q?.text).toContain("e.type LIKE 'task.%'");
    expect(q?.text).toContain("'agent.message.dropped'");
    expect(q?.text).toContain("e.type LIKE 'room.%'");
    expect(q?.text).toContain('m.thread_id = $1');
    expect(q?.text).toContain('ORDER BY e.id LIMIT $3');
  });

  it('returns plain events and drops agent.message events without a visible message', async () => {
    const { pool } = setup([row('A', 'task.cancelled'), row('B', 'agent.message')]);
    const items = await listThreadEvents(pool, USER, THREAD, 'Z', LIMIT);
    expect(items.map((i) => i.id)).toEqual(['A']);
  });
});
