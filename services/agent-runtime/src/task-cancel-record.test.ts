import { describe, expect, it } from 'vitest';
import type pg from 'pg';
import { taskCancelActivities } from './task-cancel-record.js';

const USER = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const TASK = '01ARZ3NDEKTSV4RRFFQ69G5FAX';
const EVENT_ID = '01ARZ3NDEKTSV4RRFFQ69G5FAZ';
const PAYLOAD = { taskId: TASK, agentId: 'A', threadId: 'TH', reason: 'user' as const };

/**
 * A pool whose guarded UPDATE matches a row only when the task is `unfinished`, and whose step-end
 * read finds `ended` (an event row the step committed), if given.
 */
function setup(unfinished: boolean, ended?: { id: string; type: string }) {
  const queries: { sql: string; params: unknown[] }[] = [];
  const client = {
    query: (sql: string, params: unknown[] = []) => {
      queries.push({ sql, params });
      if (sql.includes('JOIN runtime.task')) return Promise.resolve({ rows: ended ? [ended] : [] });
      const matched = sql.includes('UPDATE runtime.task') && unfinished;
      return Promise.resolve({ rows: matched ? [{ id: params[0] }] : [] });
    },
    release: () => undefined,
  };
  const pool = { connect: () => Promise.resolve(client) } as unknown as pg.Pool;
  const acts = taskCancelActivities({ pool, newId: () => EVENT_ID });
  const inserts = () => queries.filter((q) => q.sql.includes('INSERT INTO event_log.event'));
  return { acts, queries, inserts };
}

describe('recordTaskCancelled', () => {
  it('changes nothing and appends no event for a task that already finished', async () => {
    const t = setup(false);
    const recorded = await t.acts.recordTaskCancelled({
      userId: USER,
      taskId: TASK,
      payload: PAYLOAD,
    });
    expect(recorded).toEqual({ kind: 'finished' });
    const update = t.queries.find((q) => q.sql.includes('UPDATE runtime.task'));
    expect(update?.sql).toContain("'awaiting_delegations'");
    expect(update?.sql).not.toContain("'done'");
    expect(t.inserts()).toHaveLength(0);
  });

  it('cancels an unfinished task under its end lock, with task.cancelled in the same transaction', async () => {
    const t = setup(true);
    const recorded = await t.acts.recordTaskCancelled({
      userId: USER,
      taskId: TASK,
      payload: PAYLOAD,
    });
    expect(recorded).toEqual({ kind: 'cancelled' });
    const params = t.inserts()[0]?.params ?? [];
    expect(params.slice(0, 3)).toEqual([EVENT_ID, TASK, 'task.cancelled']);
    expect(JSON.parse(String(params[3]))).toEqual(PAYLOAD);
    const sqls = t.queries.map((q) => q.sql);
    expect(sqls.indexOf('COMMIT')).toBeGreaterThan(sqls.indexOf(t.inserts()[0]?.sql ?? ''));
    // The worker's final write takes the same lock, so the reply and the cancel never overlap.
    const lock = sqls.findIndex((s) => s.includes('pg_advisory_xact_lock'));
    expect(lock).toBeGreaterThan(sqls.indexOf('BEGIN'));
    expect(lock).toBeLessThan(sqls.findIndex((s) => s.includes('UPDATE runtime.task')));
  });

  it.each([
    ['agent.reply', { kind: 'replied', replyEventId: 'R' }],
    ['step.model_call', { kind: 'silent' }],
  ])('leaves a task whose step already committed its %s to finish', async (type, outcome) => {
    const t = setup(true, { id: 'R', type });
    const recorded = await t.acts.recordTaskCancelled({
      userId: USER,
      taskId: TASK,
      payload: PAYLOAD,
    });
    expect(recorded).toEqual(outcome);
    expect(t.queries.some((q) => q.sql.includes('UPDATE runtime.task'))).toBe(false);
    expect(t.inserts()).toHaveLength(0);
  });

  it("never takes a message the task posted to a room (via set) for its step's end", async () => {
    const t = setup(true);
    await t.acts.recordTaskCancelled({ userId: USER, taskId: TASK, payload: PAYLOAD });
    const read = t.queries.find((q) => q.sql.includes('JOIN runtime.task'));
    expect(read?.sql).toContain("e.payload->>'via' IS NULL");
  });
});
