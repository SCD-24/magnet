import { createPool } from '@magnet/db';
import { describe, expect, it, vi } from 'vitest';
import type pg from 'pg';
import { createRuntimeActivities } from './activities.js';

const USER = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const TASK = '01ARZ3NDEKTSV4RRFFQ69G5FAW';
const AGENT = '01ARZ3NDEKTSV4RRFFQ69G5FAX';
const EVENT = '01ARZ3NDEKTSV4RRFFQ69G5FAY';

function fakePool(): { pool: pg.Pool; query: ReturnType<typeof vi.fn> } {
  const query = vi.fn().mockResolvedValue({ rows: [], rowCount: 0 });
  const client = { query, release: vi.fn() };
  const pool = { connect: () => Promise.resolve(client) } as unknown as pg.Pool;
  return { pool, query };
}

const memory = {
  buildContext: vi.fn().mockResolvedValue({
    turns: [{ role: 'user', text: 'hi', createdAt: 't' }],
    memoryItems: [{ kind: 'fact', content: 'c', scope: 's' }],
  }),
};
const agents = {
  getAgent: vi.fn().mockResolvedValue({ instructions: 'be nice', modelClass: 'triage' }),
};

describe('runtime activities (stubbed)', () => {
  it('buildContext merges memory and agent', async () => {
    const { pool } = fakePool();
    const acts = createRuntimeActivities({ pool, memory, agents });
    const out = await acts.buildContext({ userId: USER, agentId: AGENT, threadId: TASK });
    expect(out.instructions).toBe('be nice');
    expect(out.modelClass).toBe('triage');
    expect(out.context.turns).toHaveLength(1);
    expect(out.context.memoryItems).toHaveLength(1);
  });

  it('setTaskStatus updates under user context', async () => {
    const { pool, query } = fakePool();
    const acts = createRuntimeActivities({ pool, memory, agents });
    await acts.setTaskStatus({ userId: USER, taskId: TASK, status: 'running' });
    expect(query).toHaveBeenCalledWith('UPDATE runtime.task SET status = $1 WHERE id = $2', [
      'running',
      TASK,
    ]);
  });

  it('appendTaskEvent inserts and returns the id', async () => {
    const { pool, query } = fakePool();
    const acts = createRuntimeActivities({ pool, memory, agents, newId: () => EVENT });
    const out = await acts.appendTaskEvent({
      taskId: TASK,
      userId: USER,
      type: 'task.failed',
      payload: { taskId: TASK, threadId: AGENT, error: 'boom' },
    });
    expect(out).toEqual({ eventId: EVENT });
    const insert = query.mock.calls.find((c) =>
      String(c[0]).includes('INSERT INTO event_log.event'),
    );
    expect(String(insert?.[1][3])).toContain(`"threadId":"${AGENT}"`);
    expect(query.mock.calls.some((c) => String(c[0]).includes('INSERT INTO event_log.event'))).toBe(
      true,
    );
  });

  it('rejects non-task event types', async () => {
    const { pool } = fakePool();
    const acts = createRuntimeActivities({ pool, memory, agents });
    await expect(
      acts.appendTaskEvent({
        taskId: TASK,
        userId: USER,
        type: 'message.received',
        payload: {},
      }),
    ).rejects.toThrow(/task\.\*/);
  });
});

describe.skipIf(!process.env['DATABASE_URL'])('runtime activities (database)', () => {
  it('updates status and appends an event', async () => {
    const pool = createPool(process.env['DATABASE_URL'] ?? '');
    try {
      const acts = createRuntimeActivities({ pool, memory, agents });
      await acts.setTaskStatus({ userId: USER, taskId: TASK, status: 'running' });
      const out = await acts.appendTaskEvent({
        taskId: TASK,
        userId: USER,
        type: 'task.created',
        payload: { taskId: TASK },
      });
      expect(out.eventId).toMatch(/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/);
    } finally {
      await pool.end();
    }
  });
});
