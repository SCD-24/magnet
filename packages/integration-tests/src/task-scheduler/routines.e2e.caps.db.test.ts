/**
 * Routines end to end on real Postgres (issue #188), part 2: concurrency. Concurrent cron ticks
 * and event drains fire a routine exactly once, the per-routine and per-user run caps hold under
 * concurrent fires, and parallel creates cannot exceed the per-user routine limit.
 *
 * Needs a migrated Postgres at DATABASE_URL; skipped without it. See `routines-e2e-harness.ts`.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { eventBody, scheduleBody, startE2E } from './routines-e2e-harness.js';
import type { E2E, Fixtures } from './routines-e2e-harness.js';
import { execAs, setTaskStatus } from '../../../../services/task-scheduler/src/routines-seed.js';

const DATABASE_URL = process.env['DATABASE_URL'];
const TIMEOUT_MS = 30_000;
const SKIPPED = 'routine.run.skipped';
const HOUR = 3_600_000;
const ROUTINE_LIMIT = 20;
const WORKERS = 6;

describe.skipIf(!DATABASE_URL)('routines end to end (concurrency and caps)', () => {
  let h: E2E;
  let f: Fixtures;

  beforeAll(async () => {
    h = await startE2E(DATABASE_URL ?? '');
  }, TIMEOUT_MS);
  afterAll(async () => {
    await h.close();
  });
  beforeEach(() => {
    h.at('2026-06-01T10:30:00Z');
  });
  afterEach(async () => {
    await h.cleanup();
  });

  const parallel = <T>(n: number, fn: (i: number) => Promise<T>): Promise<T[]> =>
    Promise.all(Array.from({ length: n }, (_, i) => fn(i)));
  const reasons = async (userId: string) =>
    (await h.events(userId, SKIPPED)).map((e) => e.payload['reason']);
  const finish = (userId: string) => setTaskStatus(h.seed, userId, 'done');

  it(
    'fires a due schedule routine once when many ticks race for it',
    async () => {
      f = await h.fixtures();
      const id = await h.seedRoutine(f.u.id, f.u.x);
      h.at('2026-06-01T10:30:00Z');
      await h.sync();
      h.at('2026-06-01T11:00:10Z');
      await parallel(WORKERS, () => h.tick());
      const tasks = await h.tasks(f.u.id);
      expect(tasks).toHaveLength(1);
      expect(tasks[0]?.routine_id).toBe(id);
      expect(h.startsOf(f.u.id)).toHaveLength(1);
      expect(await h.events(f.u.id, 'trigger.fired')).toHaveLength(1);
      expect(await reasons(f.u.id)).toEqual([]);
    },
    TIMEOUT_MS,
  );

  it(
    'handles each matched event once when many drains race: one task, the rest skipped once each',
    async () => {
      f = await h.fixtures();
      const id = await h.seedRoutine(f.u.id, f.u.x, { kind: 'event' });
      await h.sync();
      const cursor = await h.cursor();
      const eventIds = await parallel(5, (i) => h.event(f.u.id, 'ext.ping', { i }));
      await parallel(WORKERS, () => h.drain(cursor));
      await h.drain(cursor);
      const tasks = await h.tasks(f.u.id);
      expect(tasks.map((t) => t.routine_id)).toEqual([id]);
      expect(await h.events(f.u.id, 'trigger.fired')).toHaveLength(1);
      const skipped = await h.events(f.u.id, SKIPPED);
      expect(skipped.map((e) => e.payload['reason'])).toEqual(Array(4).fill('overlap'));
      // One skip per matched event, never two for the same one.
      const matched = skipped.map((e) => e.payload['matchedEventId']);
      expect(new Set(matched).size).toBe(4);
      const fired = (await h.events(f.u.id, 'trigger.fired'))[0]?.payload['matchedEventId'];
      expect([...matched, fired].sort()).toEqual([...eventIds].sort());
      expect(h.startsOf(f.u.id)).toHaveLength(1);
    },
    TIMEOUT_MS,
  );

  it(
    'never exceeds the per-routine run cap under concurrent fires, then reports cap_routine',
    async () => {
      f = await h.fixtures();
      const cap = 3;
      const id = await h.seedRoutine(f.u.id, f.u.x, { kind: 'event' });
      await h.sync();
      const cursor = await h.cursor();
      const over = { routineMaxRunsPerDay: cap };
      for (let round = 0; round < cap + 3; round += 1) {
        await h.event(f.u.id, 'ext.ping', { round });
        await parallel(3, () => h.drain(cursor, over));
        await finish(f.u.id);
        expect((await h.tasks(f.u.id)).length).toBeLessThanOrEqual(cap);
      }
      const tasks = await h.tasks(f.u.id);
      expect(tasks).toHaveLength(cap);
      expect(tasks.every((t) => t.routine_id === id)).toBe(true);
      expect(await reasons(f.u.id)).toEqual(Array(3).fill('cap_routine'));
      expect(h.startsOf(f.u.id)).toHaveLength(cap);

      // Runs age out of the rolling 24h window: the routine fires again.
      const later = new Date(Date.now() + 25 * HOUR);
      h.at(later.toISOString());
      await h.event(f.u.id, 'ext.ping', { later: true });
      await parallel(3, () => h.drain(cursor, over));
      expect(await h.tasks(f.u.id)).toHaveLength(cap + 1);
    },
    TIMEOUT_MS,
  );

  it(
    'never exceeds the per-user run cap across routines under concurrent ticks, sparing other users',
    async () => {
      f = await h.fixtures();
      const mine = await Promise.all(
        [f.u.x, f.u.y, f.u.x, f.u.y].map((agent) => h.seedRoutine(f.u.id, agent)),
      );
      const other = await h.seedRoutine(f.v.id, f.v.w);
      const fireAt = new Date('2026-06-01T11:00:10Z');
      await h.seedRuns(f.u.id, mine[0] ?? '', fireAt, [HOUR]);
      await h.seedRuns(f.u.id, mine[1] ?? '', fireAt, [2 * HOUR]);
      h.at('2026-06-01T10:30:00Z');
      await h.sync();
      h.at(fireAt.toISOString());
      await parallel(4, () => h.tick({ userRoutineMaxRunsPerDay: 3 }));

      // 2 seeded + exactly 1 new = the cap; the other three routines were skipped by cap_user.
      const tasks = await h.tasks(f.u.id);
      expect(tasks).toHaveLength(3);
      expect(tasks.filter((t) => t.status === 'queued')).toHaveLength(1);
      expect(await reasons(f.u.id)).toEqual(Array(3).fill('cap_user'));
      expect(h.startsOf(f.u.id)).toHaveLength(1);
      const theirs = await h.tasks(f.v.id);
      expect(theirs).toHaveLength(1);
      expect(theirs[0]?.routine_id).toBe(other);
      expect(await reasons(f.v.id)).toEqual([]);
    },
    TIMEOUT_MS,
  );

  it(
    'enforces the per-user routine limit across agents with 4 parallel creates',
    async () => {
      f = await h.fixtures();
      for (let i = 0; i < ROUTINE_LIMIT - 2; i += 1) {
        await h.seedRoutine(f.u.id, i % 2 === 0 ? f.u.x : f.u.y);
      }
      const post = (agent: string, i: number) =>
        h.call(
          'POST',
          `/v1/agents/${agent}/routines`,
          f.u,
          scheduleBody({ name: `r${String(i)}` }),
        );
      const results = await parallel(4, (i) => post(i % 2 === 0 ? f.u.x : f.u.y, i));
      expect(results.map((r) => r.status).sort()).toEqual([201, 201, 409, 409]);
      for (const res of results.filter((r) => r.status === 409)) {
        expect(await res.json()).toMatchObject({ code: 'routine_limit' });
      }
      const count = () =>
        execAs<{ n: number }>(
          h.reader,
          f.u.id,
          'SELECT count(*)::int AS n FROM scheduling.routine WHERE user_id = $1',
          [f.u.id],
        );
      expect((await count()).rows[0]?.n).toBe(ROUTINE_LIMIT);
      expect((await post(f.u.x, 9)).status).toBe(409);

      // Limits are per user: V is unaffected, and an event routine counts like any other.
      const vRes = await h.call('POST', `/v1/agents/${f.v.w}/routines`, f.v, eventBody());
      expect(vRes.status).toBe(201);
      expect((await count()).rows[0]?.n).toBe(ROUTINE_LIMIT);
    },
    TIMEOUT_MS,
  );
});
