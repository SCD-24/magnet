import { fakePool } from '@magnet/db/testing';
import { describe, expect, it, vi } from 'vitest';
import { threadTurnActivities } from './thread-turn.js';

const USER = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const TASK = '01ARZ3NDEKTSV4RRFFQ69G5FAW';
const PING_PAYLOAD = `{"user_id":"${USER}","task_id":"${TASK}"}`;

function setup(opts: { mustWait?: boolean; pingError?: Error; readError?: Error } = {}) {
  const { pool, calls } = fakePool({
    handler: (text) => {
      if (text.includes('pg_notify')) return opts.pingError ?? [];
      if (text.includes('must_wait')) return opts.readError ?? [{ must_wait: opts.mustWait }];
      return [];
    },
  });
  const logger = { warn: vi.fn() };
  const acts = threadTurnActivities({ pool, logger });
  const pings = () => calls.filter((c) => c.sql.includes('pg_notify'));
  return { acts, logger, pings, calls };
}

describe('mustWaitForTurn', () => {
  it('returns the database answer for the task', async () => {
    for (const mustWait of [true, false]) {
      const t = setup({ mustWait });
      expect(await t.acts.mustWaitForTurn({ userId: USER, taskId: TASK })).toBe(mustWait);
      const read = t.calls.find((c) => c.sql.includes('must_wait'));
      expect(read?.params).toEqual([TASK]);
    }
  });

  it('sends exactly one task_alive ping with the exact payload', async () => {
    const t = setup({ mustWait: false });
    await t.acts.mustWaitForTurn({ userId: USER, taskId: TASK });
    expect(t.pings()).toHaveLength(1);
    expect(t.pings()[0]?.sql).toContain("pg_notify('task_alive', $1)");
    expect(t.pings()[0]?.params).toEqual([PING_PAYLOAD]);
  });

  it('logs a failed ping at warn and still answers', async () => {
    const t = setup({ mustWait: true, pingError: new Error('notify down') });
    expect(await t.acts.mustWaitForTurn({ userId: USER, taskId: TASK })).toBe(true);
    expect(t.logger.warn).toHaveBeenCalledWith(
      { event: 'task_alive.ping_failed', taskId: TASK, error: 'notify down' },
      expect.any(String),
    );
  });

  it('throws when the read fails so Temporal retries', async () => {
    const t = setup({ readError: new Error('read down') });
    await expect(t.acts.mustWaitForTurn({ userId: USER, taskId: TASK })).rejects.toThrow(
      'read down',
    );
  });

  it('answers go when the task row is not found', async () => {
    const { pool } = fakePool({ handler: () => [] });
    const acts = threadTurnActivities({ pool });
    expect(await acts.mustWaitForTurn({ userId: USER, taskId: TASK })).toBe(false);
  });
});

describe('mustWaitForTurn queued ping', () => {
  it('marks the ping queued while the task must wait', async () => {
    const t = setup({ mustWait: true });
    await t.acts.mustWaitForTurn({ userId: USER, taskId: TASK });
    expect(t.pings()[0]?.params).toEqual([PING_PAYLOAD.replace('}', ',"queued":true}')]);
  });

  it('keeps the plain ping when the read fails', async () => {
    const t = setup({ readError: new Error('read down') });
    await expect(t.acts.mustWaitForTurn({ userId: USER, taskId: TASK })).rejects.toThrow();
    expect(t.pings()[0]?.params).toEqual([PING_PAYLOAD]);
  });
});
