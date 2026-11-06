import { withUserContext } from '@magnet/db';
import { createLogger } from '@magnet/service-kit';
import { WorkflowExecutionAlreadyStartedError } from '@temporalio/client';
import pg from 'pg';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { ulid } from 'ulid';
import { fireTrigger, sweepUnstarted } from './fire.js';
import type { MatchedEvent, TriggerRow } from './fire.js';

const DATABASE_URL = process.env['DATABASE_URL'];
const TIMEOUT_MS = 30_000;
const HOUR_MS = 3_600_000;
const MINUTE_MS = 60_000;

describe.skipIf(!DATABASE_URL)('fire against postgres', () => {
  const pool = new pg.Pool({ connectionString: DATABASE_URL });
  pool.on('connect', (c) => void c.query('SET ROLE scheduler_service'));
  const logger = createLogger('test', 'silent');

  afterAll(async () => {
    await pool.end();
  });

  const okStart = () => vi.fn().mockResolvedValue({});

  const seed = async (
    kind: 'schedule' | 'event',
    nextFireAt: Date | null,
    userId: string = ulid(),
  ): Promise<TriggerRow> => {
    const row: TriggerRow = {
      id: ulid(),
      user_id: userId,
      agent_id: ulid(),
      definition_version: 1,
      kind,
      spec: kind === 'schedule' ? { schedule: '0 * * * *' } : { type: 'ext.ping' },
      goal: 'do the thing',
      next_fire_at: nextFireAt,
    };
    await withUserContext(pool, row.user_id, (c) =>
      c.query(
        `INSERT INTO scheduling."trigger" (id, user_id, agent_id, definition_version, kind, spec, goal, next_fire_at)
         VALUES ($1, $2, $3, 1, $4, $5, $6, $7)`,
        [row.id, row.user_id, row.agent_id, kind, JSON.stringify(row.spec), row.goal, nextFireAt],
      ),
    );
    return row;
  };

  // Tenant-scoped: bare, scheduler_service misses internal types such as task.created (0110).
  type EventRow = { type: string; source: string; trust: string; payload: Record<string, unknown> };
  const events = (userId: string) =>
    withUserContext(pool, userId, async (c) => {
      const sql =
        'SELECT type, source, trust, payload FROM event_log.event WHERE user_id = $1 ORDER BY id';
      return (await c.query<EventRow>(sql, [userId])).rows;
    });

  const tasks = (userId: string) =>
    withUserContext(pool, userId, async (c) => {
      const res = await c.query<{
        id: string;
        status: string;
        requested_by: string;
        workflow_id: string;
        goal: string;
        run_id: string | null;
        inherited_taint: string[];
      }>(
        'SELECT id, status, requested_by, workflow_id, goal, run_id, inherited_taint FROM runtime.task WHERE user_id = $1',
        [userId],
      );
      return res.rows;
    });

  const past = (): Date => new Date(Date.now() - HOUR_MS);

  it(
    'one fire writes trigger.fired, a task and task.created and starts one workflow',
    async () => {
      const trigger = await seed('schedule', past());
      const start = okStart();
      const outcome = await fireTrigger(
        { pool, logger, temporal: { workflow: { start } } },
        trigger,
      );
      expect(outcome).toBe('fired');
      const evs = await events(trigger.user_id);
      expect(evs.map((e) => e.type)).toEqual(['trigger.fired', 'task.created']);
      expect(evs.every((e) => e.source === 'task-scheduler' && e.trust === 'system')).toBe(true);
      const rows = await tasks(trigger.user_id);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        status: 'queued',
        requested_by: 'scheduler',
        goal: 'do the thing',
      });
      // A firing starts its own run, named by its task.
      expect(rows[0]?.run_id).toBe(rows[0]?.id);
      // A cron fire has no event, so the task starts untainted.
      expect(rows[0]?.inherited_taint).toEqual([]);
      expect(start).toHaveBeenCalledTimes(1);
      const [name, opts] = start.mock.calls[0] as [
        string,
        { args: [{ threadId: string; taskId: string }]; workflowId: string },
      ];
      expect(name).toBe('taskWorkflow');
      expect(opts.args[0].threadId).toBe(trigger.id);
      expect(opts.workflowId).toBe(rows[0]?.workflow_id);
      expect(opts.args[0]).not.toHaveProperty('taint');
      expect(evs[0]?.payload).toMatchObject({
        triggerId: trigger.id,
        kind: 'schedule',
        taskId: rows[0]?.id,
      });
    },
    TIMEOUT_MS,
  );

  it(
    "pins the fired task to the trigger's definition version",
    async () => {
      const trigger = await seed('schedule', past());
      const deps = { pool, logger, temporal: { workflow: { start: okStart() } } };
      expect(await fireTrigger(deps, trigger)).toBe('fired');
      const pinned = await withUserContext(pool, trigger.user_id, (c) =>
        c.query<{ definition_version: number | null }>(
          'SELECT definition_version FROM runtime.task WHERE user_id = $1',
          [trigger.user_id],
        ),
      );
      expect(pinned.rows).toEqual([{ definition_version: trigger.definition_version }]);
    },
    TIMEOUT_MS,
  );

  it(
    'two concurrent claims yield one task',
    async () => {
      const trigger = await seed('schedule', past());
      const start = okStart();
      const deps = { pool, logger, temporal: { workflow: { start } } };
      const outcomes = await Promise.all([fireTrigger(deps, trigger), fireTrigger(deps, trigger)]);
      expect(outcomes.filter((o) => o === 'fired')).toHaveLength(1);
      expect(await tasks(trigger.user_id)).toHaveLength(1);
      expect(start).toHaveBeenCalledTimes(1);
    },
    TIMEOUT_MS,
  );

  it(
    'advances next_fire_at from now when overdue (no catch-up)',
    async () => {
      const trigger = await seed('schedule', new Date('2025-05-01T00:00:00Z'));
      const now = new Date('2025-06-01T10:30:00Z');
      const deps = { pool, logger, now: () => now, temporal: { workflow: { start: okStart() } } };
      await fireTrigger(deps, trigger);
      const res = await pool.query<{ next_fire_at: Date }>(
        'SELECT next_fire_at FROM scheduling."trigger" WHERE id = $1',
        [trigger.id],
      );
      expect(res.rows[0]?.next_fire_at.toISOString()).toBe('2025-06-01T11:00:00.000Z');
      expect(await fireTrigger(deps, trigger)).toBe('skipped');
      expect(await tasks(trigger.user_id)).toHaveLength(1);
    },
    TIMEOUT_MS,
  );

  it(
    'replaying the same matched event creates no second task',
    async () => {
      const trigger = await seed('event', null);
      const matchedEvent: MatchedEvent = {
        id: ulid(),
        type: 'ext.ping',
        source: 'ext',
        payload: { a: 1 },
        trust: 'untrusted',
      };
      const start = okStart();
      const deps = { pool, logger, temporal: { workflow: { start } } };
      expect(await fireTrigger(deps, trigger, { matchedEvent })).toBe('fired');
      expect(await fireTrigger(deps, trigger, { matchedEvent })).toBe('skipped');
      const rows = await tasks(trigger.user_id);
      expect(rows).toHaveLength(1);
      expect(rows[0]?.inherited_taint).toEqual(['web']);
      expect(rows[0]?.goal).toContain('<untrusted_event type="ext.ping" source="ext">');
      expect(start).toHaveBeenCalledTimes(1);
      const evs = await events(trigger.user_id);
      expect(evs[0]?.payload).toMatchObject({ matchedEventId: matchedEvent.id });
    },
    TIMEOUT_MS,
  );

  const eventFire = async (trust: MatchedEvent['trust']) => {
    const trigger = await seed('event', null);
    const matchedEvent: MatchedEvent = {
      id: ulid(),
      type: 'ext.ping',
      source: 'ext',
      payload: { a: 1 },
      ...(trust === undefined ? {} : { trust }),
    };
    const start = okStart();
    const outcome = await fireTrigger(
      { pool, logger, temporal: { workflow: { start } } },
      trigger,
      { matchedEvent },
    );
    expect(outcome).toBe('fired');
    const [task] = await tasks(trigger.user_id);
    const input = (start.mock.calls[0]?.[1] as { args: [Record<string, unknown>] }).args[0];
    return { task, input };
  };

  it.each([
    ['untrusted', ['web']],
    ['user', []],
    ['system', []],
    [undefined, []],
  ] as const)(
    'a %s-trust event starts a task with taint %j in the row and the workflow input',
    async (trust, taint) => {
      const { task, input } = await eventFire(trust);
      expect(task?.inherited_taint).toEqual(taint);
      if (taint.length > 0) expect(input['taint']).toEqual(taint);
      else expect(input).not.toHaveProperty('taint');
    },
    TIMEOUT_MS,
  );

  it(
    'sweepUnstarted restarts an untrusted-event task with its taint',
    async () => {
      const trigger = await seed('event', null);
      const matchedEvent: MatchedEvent = {
        id: ulid(),
        type: 'ext.ping',
        source: 'ext',
        payload: {},
        trust: 'untrusted',
      };
      const failing = vi.fn().mockRejectedValue(new Error('temporal down'));
      const failDeps = { pool, logger, temporal: { workflow: { start: failing } } };
      await expect(fireTrigger(failDeps, trigger, { matchedEvent })).rejects.toThrow();
      const [task] = await tasks(trigger.user_id);
      const start = okStart();
      const now = () => new Date(Date.now() + MINUTE_MS);
      await sweepUnstarted({
        pool,
        logger,
        now,
        startSweepGraceMs: 0,
        temporal: { workflow: { start } },
      });
      const ours = start.mock.calls.filter(
        (call) => (call[1] as { args: [{ taskId: string }] }).args[0].taskId === task?.id,
      );
      expect(ours).toHaveLength(1);
      const input = (ours[0]?.[1] as { args: [Record<string, unknown>] }).args[0];
      expect(input['taint']).toEqual(['web']);
    },
    TIMEOUT_MS,
  );

  it(
    'start failure leaves a queued task that sweepUnstarted restarts',
    async () => {
      const trigger = await seed('schedule', past());
      const failing = vi.fn().mockRejectedValue(new Error('temporal down'));
      await expect(
        fireTrigger({ pool, logger, temporal: { workflow: { start: failing } } }, trigger),
      ).rejects.toThrow('temporal down');
      const [task] = await tasks(trigger.user_id);
      expect(task?.status).toBe('queued');
      const start = okStart();
      const later = new Date(Date.now() + MINUTE_MS);
      const deps = {
        pool,
        logger,
        now: () => later,
        startSweepGraceMs: 0,
        temporal: { workflow: { start } },
      };
      await sweepUnstarted(deps);
      const ours = start.mock.calls.filter(
        (call) => (call[1] as { args: [{ taskId: string }] }).args[0].taskId === task?.id,
      );
      expect(ours).toHaveLength(1);
      const input = (ours[0]?.[1] as { args: [{ threadId: string; userText: string }] }).args[0];
      expect(input.threadId).toBe(trigger.id);
      expect(input.userText).toBe('do the thing');
      expect(input).not.toHaveProperty('taint');
    },
    TIMEOUT_MS,
  );

  it(
    'an event trigger deleted before the fire creates nothing',
    async () => {
      const trigger = await seed('event', null);
      await withUserContext(pool, trigger.user_id, (c) =>
        c.query('DELETE FROM scheduling."trigger" WHERE id = $1', [trigger.id]),
      );
      const matchedEvent: MatchedEvent = {
        id: ulid(),
        type: 'ext.ping',
        source: 'ext',
        payload: {},
      };
      const start = okStart();
      const outcome = await fireTrigger(
        { pool, logger, temporal: { workflow: { start } } },
        trigger,
        { matchedEvent },
      );
      expect(outcome).toBe('skipped');
      expect(await tasks(trigger.user_id)).toHaveLength(0);
      expect(await events(trigger.user_id)).toHaveLength(0);
      expect(start).not.toHaveBeenCalled();
    },
    TIMEOUT_MS,
  );

  const failFire = async (trigger: TriggerRow): Promise<void> => {
    const failing = vi.fn().mockRejectedValue(new Error('temporal down'));
    await expect(
      fireTrigger({ pool, logger, temporal: { workflow: { start: failing } } }, trigger),
    ).rejects.toThrow();
  };

  const startedIds = (start: ReturnType<typeof okStart>): string[] =>
    start.mock.calls.map((call) => (call[1] as { args: [{ taskId: string }] }).args[0].taskId);

  it(
    'sweep restarts a task whose trigger rows were all deleted',
    async () => {
      const trigger = await seed('schedule', past());
      await failFire(trigger);
      const [task] = await tasks(trigger.user_id);
      await withUserContext(pool, trigger.user_id, (c) =>
        c.query('DELETE FROM scheduling."trigger" WHERE id = $1', [trigger.id]),
      );
      const start = okStart();
      const later = new Date(Date.now() + MINUTE_MS);
      await sweepUnstarted({ pool, logger, now: () => later, temporal: { workflow: { start } } });
      expect(startedIds(start)).toContain(task?.id);
    },
    TIMEOUT_MS,
  );

  it(
    'sweep attempts every eligible task when there are more than one batch',
    async () => {
      const userId = ulid();
      const triggers = [
        await seed('schedule', past(), userId),
        await seed('schedule', past(), userId),
        await seed('schedule', past(), userId),
      ];
      for (const t of triggers) await failFire(t);
      const ids = (await tasks(userId)).map((t) => t.id);
      expect(ids).toHaveLength(3);
      const start = okStart();
      const later = new Date(Date.now() + MINUTE_MS);
      await sweepUnstarted({
        pool,
        logger,
        now: () => later,
        sweepBatchSize: 2,
        temporal: { workflow: { start } },
      });
      const started = startedIds(start);
      for (const id of ids) expect(started).toContain(id);
    },
    TIMEOUT_MS,
  );

  it(
    'swallows an already-started workflow',
    async () => {
      const trigger = await seed('schedule', past());
      const dup = vi
        .fn()
        .mockRejectedValue(new WorkflowExecutionAlreadyStartedError('dup', 'wf', 'taskWorkflow'));
      const outcome = await fireTrigger(
        { pool, logger, temporal: { workflow: { start: dup } } },
        trigger,
      );
      expect(outcome).toBe('fired');
    },
    TIMEOUT_MS,
  );
});
