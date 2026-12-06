import { createLogger } from '@magnet/service-kit';
import type pg from 'pg';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { ulid } from 'ulid';
import { fireTrigger, sweepUnstarted } from './fire.js';
import type { MatchedEvent, TriggerRow } from './fire.js';
import {
  createSeed,
  execAs,
  purge,
  setAccountStatus,
  setErasureRequest,
  updateErasureRequest,
} from './routines-seed.js';

const DATABASE_URL = process.env['DATABASE_URL'];
const TIMEOUT_MS = 30_000;
const MINUTE_MS = 60_000;
const TRIGGER_COLUMNS = 'id, user_id, agent_id, definition_version, kind, spec, goal, next_fire_at';

describe.skipIf(!DATABASE_URL)('no new scheduler run for a suspended account (postgres)', () => {
  const seed = createSeed(DATABASE_URL ?? '');
  const pool = seed.scheduler;
  const logger = createLogger('test', 'silent');
  const users: string[] = [];

  afterAll(async () => {
    await purge(seed, users);
    await seed.close();
  });

  const okStart = () => vi.fn().mockResolvedValue({});
  const depsWith = (start: ReturnType<typeof okStart>, at?: Date) => ({
    pool,
    logger,
    temporal: { workflow: { start } },
    ...(at === undefined ? {} : { now: () => at }),
  });

  const seedTrigger = async (
    kind: 'schedule' | 'event',
    nextFireAt: Date | null,
    routineId: string | null = null,
  ) => {
    const userId = ulid();
    users.push(userId);
    const spec = kind === 'schedule' ? { schedule: '0 * * * *' } : { type: 'ext.ping' };
    const row = await execAs<TriggerRow>(
      pool,
      userId,
      `INSERT INTO scheduling."trigger" (id, user_id, agent_id, definition_version, kind, spec, goal, next_fire_at, routine_id)
       VALUES ($1, $2, $3, 1, $4, $5, 'do the thing', $6, $7) RETURNING ${TRIGGER_COLUMNS}, routine_id`,
      [ulid(), userId, ulid(), kind, JSON.stringify(spec), nextFireAt, routineId],
    );
    return row.rows[0] as TriggerRow;
  };

  const reread = async (t: TriggerRow): Promise<TriggerRow> =>
    (
      await execAs<TriggerRow>(
        pool,
        t.user_id,
        `SELECT ${TRIGGER_COLUMNS} FROM scheduling."trigger" WHERE id = $1`,
        [t.id],
      )
    ).rows[0] as TriggerRow;

  const taskIds = async (userId: string): Promise<string[]> =>
    (
      await execAs<{ id: string }>(seed.reader, userId, 'SELECT id FROM runtime.task ORDER BY id')
    ).rows.map((r) => r.id);

  const eventTypes = async (userId: string): Promise<string[]> =>
    (
      await execAs<{ type: string }>(
        pool,
        userId,
        'SELECT type FROM event_log.event WHERE user_id = $1 ORDER BY id',
        [userId],
      )
    ).rows.map((r) => r.type);

  const ping = (): MatchedEvent => ({ id: ulid(), type: 'ext.ping', source: 'ext', payload: {} });

  it(
    'a schedule fire is consumed with no task while suspended, and the next one runs once restored',
    async () => {
      const trigger = await seedTrigger('schedule', new Date('2025-05-01T00:00:00Z'));
      await setAccountStatus(seed, trigger.user_id, 'suspended');
      const start = okStart();
      const suspendedAt = new Date('2025-06-01T10:30:00Z');
      expect(await fireTrigger(depsWith(start, suspendedAt), trigger)).toBe('skipped');
      expect(await taskIds(trigger.user_id)).toEqual([]);
      expect(await eventTypes(trigger.user_id)).toEqual([]);
      // The due slot is consumed (no backlog), not left due to starve other triggers.
      const after = await reread(trigger);
      expect(after.next_fire_at?.toISOString()).toBe('2025-06-01T11:00:00.000Z');

      await setAccountStatus(seed, trigger.user_id, 'approved');
      const restoredAt = new Date('2025-06-01T11:05:00Z');
      expect(await fireTrigger(depsWith(start, restoredAt), after)).toBe('fired');
      expect(await taskIds(trigger.user_id)).toHaveLength(1);
      expect(start).toHaveBeenCalledTimes(1);
    },
    TIMEOUT_MS,
  );

  const skipMarkers = async (t: TriggerRow): Promise<number> =>
    (
      await execAs(
        pool,
        t.user_id,
        'SELECT 1 FROM scheduling.suspended_skip WHERE trigger_id = $1',
        [t.id],
      )
    ).rowCount ?? 0;

  it.each([
    ['definition', null],
    ['routine', ulid()],
  ])(
    'a %s event seen while suspended never runs after restore; a later event does',
    async (_kind, routineId) => {
      const trigger = await seedTrigger('event', null, routineId);
      await setAccountStatus(seed, trigger.user_id, 'suspended');
      const start = okStart();
      const stale = ping();
      expect(await fireTrigger(depsWith(start), trigger, { matchedEvent: stale })).toBe('skipped');
      expect(await taskIds(trigger.user_id)).toEqual([]);
      expect(await eventTypes(trigger.user_id)).toEqual([]);

      await setAccountStatus(seed, trigger.user_id, 'approved');
      // The drain re-reads the cursor lookback after restore: the stale event is handled again.
      expect(await fireTrigger(depsWith(start), trigger, { matchedEvent: stale })).toBe('skipped');
      expect(await taskIds(trigger.user_id)).toEqual([]);
      expect(await fireTrigger(depsWith(start), trigger, { matchedEvent: ping() })).toBe('fired');
      expect(await taskIds(trigger.user_id)).toHaveLength(1);
      expect(start).toHaveBeenCalledTimes(1);
      expect((await reread(trigger)).definition_version).toBe(1);

      // The marker never blocks deleting its trigger; it goes with it.
      expect(await skipMarkers(trigger)).toBe(1);
      await execAs(pool, trigger.user_id, 'DELETE FROM scheduling."trigger" WHERE id = $1', [
        trigger.id,
      ]);
      expect(await skipMarkers(trigger)).toBe(0);
    },
    TIMEOUT_MS,
  );

  it(
    'the sweep leaves an unstarted task queued while suspended and starts it once restored',
    async () => {
      const trigger = await seedTrigger('event', null);
      const failing = vi.fn().mockRejectedValue(new Error('temporal down'));
      await expect(
        fireTrigger(depsWith(failing), trigger, { matchedEvent: ping() }),
      ).rejects.toThrow();
      const [taskId] = await taskIds(trigger.user_id);
      await setAccountStatus(seed, trigger.user_id, 'suspended');
      const later = new Date(Date.now() + MINUTE_MS);
      const start = okStart();
      const startedOurs = () =>
        start.mock.calls.filter(
          (call) => (call[1] as { args: [{ taskId: string }] }).args[0].taskId === taskId,
        );
      await sweepUnstarted({ ...depsWith(start, later), startSweepGraceMs: 0 });
      expect(startedOurs()).toHaveLength(0);

      await setAccountStatus(seed, trigger.user_id, 'approved');
      await sweepUnstarted({ ...depsWith(start, later), startSweepGraceMs: 0 });
      expect(startedOurs()).toHaveLength(1);
    },
    TIMEOUT_MS,
  );

  it(
    'an erasure-pending account: a schedule fire is consumed with no task, and runs after a cancel',
    async () => {
      const trigger = await seedTrigger('schedule', new Date('2025-05-01T00:00:00Z'));
      await setAccountStatus(seed, trigger.user_id, 'approved');
      const request = await setErasureRequest(seed, trigger.user_id, 'pending');
      const start = okStart();
      expect(await fireTrigger(depsWith(start, new Date('2025-06-01T10:30:00Z')), trigger)).toBe(
        'skipped',
      );
      expect(await taskIds(trigger.user_id)).toEqual([]);
      expect(await eventTypes(trigger.user_id)).toEqual([]);
      const after = await reread(trigger);
      expect(after.next_fire_at?.toISOString()).toBe('2025-06-01T11:00:00.000Z');
      expect(start).not.toHaveBeenCalled();

      await updateErasureRequest(seed, trigger.user_id, request, 'cancelled');
      const restoredAt = new Date('2025-06-01T11:05:00Z');
      expect(await fireTrigger(depsWith(start, restoredAt), after)).toBe('fired');
      expect(await taskIds(trigger.user_id)).toHaveLength(1);
      expect(start).toHaveBeenCalledTimes(1);
    },
    TIMEOUT_MS,
  );

  it.each([
    ['definition', null, 'pending'],
    ['routine', ulid(), 'pending'],
    ['definition', null, 'running'],
    ['routine', ulid(), 'running'],
  ] as const)(
    'an erasure-pending account (%s trigger, request %s%s): an event never runs, even after a cancel',
    async (_kind, routineId, state) => {
      const trigger = await seedTrigger('event', null, routineId);
      await setAccountStatus(seed, trigger.user_id, 'approved');
      const request = await setErasureRequest(seed, trigger.user_id, 'pending');
      if (state === 'running')
        await updateErasureRequest(seed, trigger.user_id, request, 'running');
      const start = okStart();
      const stale = ping();
      expect(await fireTrigger(depsWith(start), trigger, { matchedEvent: stale })).toBe('skipped');
      expect(await taskIds(trigger.user_id)).toEqual([]);
      expect(await eventTypes(trigger.user_id)).toEqual([]);
      expect(await skipMarkers(trigger)).toBe(1);

      await updateErasureRequest(seed, trigger.user_id, request, 'cancelled', state);
      expect(await fireTrigger(depsWith(start), trigger, { matchedEvent: stale })).toBe('skipped');
      expect(await taskIds(trigger.user_id)).toEqual([]);
      expect(await fireTrigger(depsWith(start), trigger, { matchedEvent: ping() })).toBe('fired');
      expect(await taskIds(trigger.user_id)).toHaveLength(1);
      expect(start).toHaveBeenCalledTimes(1);
    },
    TIMEOUT_MS,
  );

  it(
    'the sweep leaves an unstarted task queued during an erasure grace period',
    async () => {
      const trigger = await seedTrigger('event', null);
      await setAccountStatus(seed, trigger.user_id, 'approved');
      const failing = vi.fn().mockRejectedValue(new Error('temporal down'));
      await expect(
        fireTrigger(depsWith(failing), trigger, { matchedEvent: ping() }),
      ).rejects.toThrow();
      const [taskId] = await taskIds(trigger.user_id);
      const request = await setErasureRequest(seed, trigger.user_id, 'pending');
      const later = new Date(Date.now() + MINUTE_MS);
      const start = okStart();
      const startedOurs = () =>
        start.mock.calls.filter(
          (call) => (call[1] as { args: [{ taskId: string }] }).args[0].taskId === taskId,
        );
      await sweepUnstarted({ ...depsWith(start, later), startSweepGraceMs: 0 });
      expect(startedOurs()).toHaveLength(0);

      await updateErasureRequest(seed, trigger.user_id, request, 'cancelled');
      await sweepUnstarted({ ...depsWith(start, later), startSweepGraceMs: 0 });
      expect(startedOurs()).toHaveLength(1);
    },
    TIMEOUT_MS,
  );

  it(
    'a suspended account stays suspended with an open erasure request (precedence)',
    async () => {
      const trigger = await seedTrigger('schedule', new Date('2025-05-01T00:00:00Z'));
      await setAccountStatus(seed, trigger.user_id, 'suspended');
      await setErasureRequest(seed, trigger.user_id, 'pending');
      const start = okStart();
      expect(await fireTrigger(depsWith(start, new Date('2025-06-01T10:30:00Z')), trigger)).toBe(
        'skipped',
      );
      expect(start).not.toHaveBeenCalled();
    },
    TIMEOUT_MS,
  );

  it(
    'a failing account lookup starts nothing and leaves the schedule due for the next tick',
    async () => {
      const due = new Date('2025-05-01T00:00:00Z');
      const trigger = await seedTrigger('schedule', due);
      // The pooled client itself is never mutated: it goes back to the pool unchanged.
      const failingPool = {
        connect: async () => {
          const client = await pool.connect();
          const query = client.query.bind(client) as (...a: unknown[]) => Promise<unknown>;
          const failLookup = (...a: unknown[]) =>
            String(a[0]).includes('get_account_status')
              ? Promise.reject(new Error('lookup down'))
              : query(...a);
          return { query: failLookup, release: () => client.release() };
        },
      } as unknown as pg.Pool;
      const start = okStart();
      const deps = { ...depsWith(start, new Date('2025-06-01T10:30:00Z')), pool: failingPool };
      await expect(fireTrigger(deps, trigger)).rejects.toThrow('lookup down');
      expect(await taskIds(trigger.user_id)).toEqual([]);
      expect((await reread(trigger)).next_fire_at?.toISOString()).toBe(due.toISOString());
      expect(start).not.toHaveBeenCalled();
    },
    TIMEOUT_MS,
  );
});
