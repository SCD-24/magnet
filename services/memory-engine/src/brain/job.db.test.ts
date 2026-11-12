import { SYSTEM_USER_ID, withSystemContext, withUserContext } from '@magnet/db';
import { createLogger } from '@magnet/service-kit';
import pg from 'pg';
import { ulid } from 'ulid';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { unique } from '../context-harness.js';
import { runBrainJob } from './job.js';
import type { BrainJobResult } from './job.js';
import { keyAt } from './keys.js';
import type { CallShape } from './keys.js';
import { startBrainLoop } from './loop.js';
import { MAX_LESSONS_PER_BLOCK } from './shadow.js';

const hasDb = Boolean(process.env.DATABASE_URL);
const NOW = new Date('2026-06-01T00:00:00Z');
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const USUAL_RUNS = 10;
/** Successes that keep a clone's base rate surprising against the fifteen teaching failures. */
const BUSY_RUNS = 50;
const logger = createLogger('memory-engine-test', 'silent');
const FAIL: CallShape = { tool: 'shell', program: 'git', subcommand: 'clone', names: ['url'] };
const FIXED: CallShape = { ...FAIL, names: ['c', 'url'] };
const BRAIN_TABLES = [
  ...['paused_group', 'setting', 'job_state', 'base_rate'],
  ...['lesson', 'lesson_evidence', 'served'],
];

const EVENT_SQL = `INSERT INTO event_log.event
    (id, agent_id, task_id, type, payload, occurred_at, user_id, source, trust)
  VALUES ($1, $2, $3, 'tool.outcome', $4, $5, $6, 'test', 'system')`;

interface Call {
  task: string;
  shape: CallShape;
  ok: boolean;
  at: number;
  /** A call that never ran: its tool.outcome status, with a not_run errorClass. */
  notRun?: 'error' | 'denied' | 'expired';
}

async function asWriter<T>(pool: pg.Pool, user: string, fn: (c: pg.PoolClient) => Promise<T>) {
  const scoped = async (c: pg.PoolClient): Promise<T> => {
    await c.query('SET LOCAL ROLE brain_writer');
    return fn(c);
  };
  return user === SYSTEM_USER_ID
    ? withSystemContext(pool, scoped)
    : withUserContext(pool, user, scoped);
}

async function seedCalls(pool: pg.Pool, user: string, agent: string, calls: readonly Call[]) {
  await withUserContext(pool, user, async (c) => {
    for (const call of calls) {
      const payload = {
        ...{
          taskId: call.task,
          agentId: agent,
          toolRef: 'shell',
          action: 'run',
          requestId: unique(),
        },
        ...{ callShape: call.shape, status: call.notRun ?? (call.ok ? 'ok' : 'error'), taint: [] },
        errorClass: call.notRun ? `not_run:${call.notRun}` : call.ok ? 'ok' : 'exit:128',
      };
      const at = new Date(call.at);
      await c.query(EVENT_SQL, [ulid(call.at), agent, call.task, payload, at, user]);
    }
  });
}

const at = (day: number, hour: number): number => NOW.getTime() - day * DAY_MS + hour * HOUR_MS;

/** A task that fails the clone on that day and recovers an hour later by adding one name. */
function recovery(task: string, name: string, day: number): Call[] {
  return [
    { task, shape: FAIL, ok: false, at: at(day, 0) },
    { task, shape: { ...FAIL, names: [name, 'url'] }, ok: true, at: at(day, 1) },
  ];
}

/** Clones that just work, one an hour from that day on, so failures stay surprising. */
function usual(task: string, runs: number, day: number): Call[] {
  return Array.from({ length: runs }, (_, i) => ({ task, shape: FAIL, ok: true, at: at(day, i) }));
}

/**
 * Ten usual successes, two tasks that fail and recover by adding -c, one that fails for good, and
 * calls that never ran, which the job must neither count nor learn from.
 */
function history(tasks: readonly string[]): Call[] {
  const [usual, first, second, third] = tasks as [string, string, string, string];
  const calls: Call[] = Array.from({ length: USUAL_RUNS }, (_, i) => ({
    ...{ task: usual, shape: FAIL, ok: true, at: at(10, i) },
  }));
  for (const [day, task] of [
    [5, first],
    [4, second],
  ] as const) {
    calls.push({ task, shape: FAIL, ok: false, at: at(day, 0) });
    calls.push({ task, shape: FIXED, ok: true, at: at(day, 1) });
  }
  calls.push({ task: third, shape: FAIL, ok: false, at: at(3, 0) });
  for (const [hour, notRun] of [
    [1, 'error'],
    [2, 'denied'],
    [3, 'expired'],
  ] as const) {
    calls.push({ task: third, shape: FAIL, ok: false, at: at(3, hour), notRun });
  }
  return calls;
}

async function setMode(pool: pg.Pool, user: string, mode: string): Promise<void> {
  await asWriter(pool, user, (c) =>
    c.query('INSERT INTO brain.setting (user_id, agent_id, mode) VALUES ($1, NULL, $2)', [
      user,
      mode,
    ]),
  );
}

async function rows(
  pool: pg.Pool,
  user: string,
  table: string,
): Promise<Record<string, unknown>[]> {
  return asWriter(pool, user, async (c) => (await c.query(`SELECT * FROM brain.${table}`)).rows);
}

async function snapshot(pool: pg.Pool, user: string): Promise<string> {
  const all = await Promise.all(BRAIN_TABLES.map((t) => rows(pool, user, t)));
  return JSON.stringify(all.map((r) => r.map((row) => JSON.stringify(row)).sort()));
}

describe.skipIf(!hasDb)('brain job (requires DATABASE_URL)', () => {
  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  const shadowUser = unique();
  const offUser = unique();
  const agent = unique();
  const tasks = [unique(), unique(), unique(), unique()];
  const run = (): Promise<BrainJobResult> => runBrainJob(pool, { logger, now: () => NOW });
  let first: BrainJobResult;

  beforeAll(async () => {
    for (const user of [shadowUser, offUser]) await seedCalls(pool, user, agent, history(tasks));
    await setMode(pool, shadowUser, 'shadow');
    await setMode(pool, offUser, 'off');
    // The system id passes the ulid domain but withUserContext refuses it, so this user fails.
    await setMode(pool, SYSTEM_USER_ID, 'shadow');
    first = await run();
  });

  afterAll(async () => {
    for (const user of [shadowUser, offUser, SYSTEM_USER_ID]) {
      await asWriter(pool, user, async (c) => {
        for (const t of [...BRAIN_TABLES].reverse()) await c.query(`DELETE FROM brain.${t}`);
      });
    }
    await pool.end();
  });

  it('rebuilds base rates for the enabled user', async () => {
    const shapeKey = keyAt(FAIL, 'shape');
    const rates = await rows(pool, shadowUser, 'base_rate');
    expect(rates.map((r) => r['key_level']).sort()).toEqual([
      'program',
      'shape',
      'subcommand',
      'tool',
    ]);
    expect(rates.find((r) => r['key'] === shapeKey)).toMatchObject({
      ...{ observations: USUAL_RUNS + 3, successes: USUAL_RUNS },
      window_start: new Date(NOW.getTime() - 90 * DAY_MS),
    });
  });

  it('learns a fix seen in two tasks and a dead end, with their evidence', async () => {
    const lessons = await rows(pool, shadowUser, 'lesson');
    const byKind = Object.fromEntries(lessons.map((l) => [l['kind'], l]));
    expect(Object.keys(byKind).sort()).toEqual(['dead_end', 'fix']);
    expect(byKind['fix']).toMatchObject({ state: 'active', tasks_seen: 2, fix: { added: ['c'] } });
    expect(byKind['dead_end']).toMatchObject({ state: 'candidate', tasks_seen: 1 });
    const evidence = await rows(pool, shadowUser, 'lesson_evidence');
    const fixEvidence = evidence.filter((e) => e['lesson_id'] === byKind['fix']?.['id']);
    expect(fixEvidence.map((e) => e['task_id']).sort()).toEqual([tasks[1], tasks[2]].sort());
  });

  it('records what shadow mode would have served after the later failure', async () => {
    const fix = (await rows(pool, shadowUser, 'lesson')).find((l) => l['kind'] === 'fix');
    const served = await rows(pool, shadowUser, 'served');
    expect(served).toHaveLength(1);
    expect(served[0]).toMatchObject({
      ...{ task_id: tasks[3], lesson_id: fix?.['id'], agent_id: agent },
      ...{ stage: 'after_error', mode: 'shadow', followed: null, worked: null },
    });
  });

  it('leaves a user whose mode is off untouched', async () => {
    for (const t of BRAIN_TABLES.filter((name) => name !== 'setting')) {
      expect(await rows(pool, offUser, t), t).toEqual([]);
    }
  });

  it('keeps going when one user fails', () => {
    expect(first.failed).toBeGreaterThanOrEqual(1);
    expect(first.users - first.failed).toBeGreaterThanOrEqual(1);
  });

  it('changes nothing when run again over the same events', async () => {
    const before = await snapshot(pool, shadowUser);
    await run();
    expect(await snapshot(pool, shadowUser)).toEqual(before);
  });

  it('learns nothing for a paused group, and after a resume only what came after it', async () => {
    const lessons = () => rows(pool, shadowUser, 'lesson');
    const fixOf = async () => (await lessons()).find((l) => l['kind'] === 'fix');
    const pause =
      "INSERT INTO brain.paused_group (user_id, kind, name) VALUES ($1, 'program', 'git')";
    await asWriter(pool, shadowUser, (c) => c.query(pause, [shadowUser]));
    const before = JSON.stringify((await lessons()).map((l) => JSON.stringify(l)).sort());
    const evidence = (await rows(pool, shadowUser, 'lesson_evidence')).length;
    const fixedAgain: Call[] = [
      ...usual(unique(), BUSY_RUNS, 20),
      { task: tasks[3]!, shape: FIXED, ok: true, at: at(3, 1) },
      ...recovery(unique(), 'b', 2),
      ...recovery(unique(), 'b', 1),
    ];
    await seedCalls(pool, shadowUser, agent, fixedAgain);
    await run();
    expect(JSON.stringify((await lessons()).map((l) => JSON.stringify(l)).sort())).toEqual(before);
    expect(await rows(pool, shadowUser, 'lesson_evidence')).toHaveLength(evidence);
    const resume = 'UPDATE brain.paused_group SET paused = false, learn_from = $1';
    await asWriter(pool, shadowUser, (c) => c.query(resume, [new Date(at(1, 2))]));
    const later = unique();
    await seedCalls(pool, shadowUser, agent, recovery(later, 'c', 0.5));
    await run();
    const fix = await fixOf();
    expect(fix?.['tasks_seen']).toBe(3);
    const fixEvidence = (await rows(pool, shadowUser, 'lesson_evidence')).filter(
      (e) => e['lesson_id'] === fix?.['id'],
    );
    expect(fixEvidence.map((e) => e['task_id']).sort()).toEqual([tasks[1], tasks[2], later].sort());
    const added = (await lessons()).map((l) => (l['fix'] as { added?: string[] }).added ?? []);
    expect(added.some((names) => names.includes('b'))).toBe(false);
  });
});

describe.skipIf(!hasDb)('brain job serving limits (requires DATABASE_URL)', () => {
  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  const agent = unique();
  const users: string[] = [];
  const job = (now: number) => runBrainJob(pool, { logger, now: () => new Date(now) });
  const served = (user: string) => rows(pool, user, 'served');
  const blockOf = (r: Record<string, unknown>): string =>
    `${String(r['task_id'])}|${String(r['stage'])}|${String((r['served_at'] as Date).getTime())}`;

  async function shadowUserWith(calls: readonly Call[]): Promise<string> {
    const user = unique();
    users.push(user);
    await seedCalls(pool, user, agent, calls);
    await setMode(pool, user, 'shadow');
    return user;
  }

  afterAll(async () => {
    for (const user of users) {
      await asWriter(pool, user, async (c) => {
        for (const t of [...BRAIN_TABLES].reverse()) await c.query(`DELETE FROM brain.${t}`);
      });
    }
    await pool.end();
  });

  it('serves at most two lessons for one error and adds nothing when re-run', async () => {
    const target = unique();
    const teach = ['b', 'c', 'd'].flatMap((name, i) => [
      ...recovery(unique(), name, 9 - 2 * i),
      ...recovery(unique(), name, 8 - 2 * i),
    ]);
    const fail: Call = { task: target, shape: FAIL, ok: false, at: at(1, 0) };
    const user = await shadowUserWith([...usual(unique(), BUSY_RUNS, 20), ...teach, fail]);
    await job(NOW.getTime());
    const first = await served(user);
    await job(NOW.getTime());
    const second = await served(user);
    expect(second.map(blockOf).sort()).toEqual(first.map(blockOf).sort());
    expect(first.filter((r) => r['task_id'] === target)).toHaveLength(MAX_LESSONS_PER_BLOCK);
    const perBlock = new Map<string, number>();
    for (const r of second) perBlock.set(blockOf(r), (perBlock.get(blockOf(r)) ?? 0) + 1);
    expect(Math.max(...perBlock.values())).toBeLessThanOrEqual(MAX_LESSONS_PER_BLOCK);
  });

  it('serves no lesson into a call made before the lesson was active', async () => {
    const tasks = [unique(), unique(), unique(), unique()];
    const early: Call = { task: unique(), shape: FAIL, ok: false, at: at(20, 0) };
    const user = await shadowUserWith([
      ...history(tasks),
      ...usual(tasks[0]!, USUAL_RUNS, 12),
      early,
    ]);
    await job(NOW.getTime());
    const byTask = (await served(user)).map((r) => r['task_id']);
    expect(byTask).not.toContain(early.task);
    expect(byTask).toContain(tasks[3]);
  });

  it('gives a task spanning two runs one before-call block per call kind', async () => {
    const task = unique();
    const teach = ['b', 'c', 'd'].flatMap((name) =>
      [5, 6, 7, 8, 9].flatMap((day) => recovery(unique(), name, day)),
    );
    const calls: Call[] = [1, 0.25].map((hours) => ({
      ...{ task, shape: FAIL, ok: true, at: NOW.getTime() - hours * HOUR_MS },
    }));
    const user = await shadowUserWith([...usual(unique(), BUSY_RUNS, 20), ...teach, ...calls]);
    await job(NOW.getTime() - HOUR_MS / 2);
    await job(NOW.getTime());
    const mine = (await served(user)).filter((r) => r['task_id'] === task);
    expect(mine.map((r) => r['stage'])).toEqual(['before_call', 'before_call']);
    expect(new Set(mine.map(blockOf)).size).toBe(1);
  });
});

describe('brain loop', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('is disabled at interval 0 and never runs', async () => {
    const job = vi.fn(() => Promise.resolve());
    const loop = startBrainLoop({ intervalMs: 0, run: job, logger });
    expect(loop.enabled).toBe(false);
    await loop.stop();
    expect(job).not.toHaveBeenCalled();
  });

  it('runs once per interval, survives a failed run, and stops', async () => {
    vi.useFakeTimers();
    const job = vi.fn().mockRejectedValueOnce(new Error('boom')).mockResolvedValue(undefined);
    const loop = startBrainLoop({ intervalMs: HOUR_MS, run: job, logger });
    expect(job).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(HOUR_MS);
    await vi.advanceTimersByTimeAsync(HOUR_MS);
    expect(job).toHaveBeenCalledTimes(2);
    await loop.stop();
    await vi.advanceTimersByTimeAsync(HOUR_MS);
    expect(job).toHaveBeenCalledTimes(2);
  });
});
