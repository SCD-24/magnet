import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import { dbUrl, fixture, randomUlid } from './__fixtures__/db.js';
import {
  asOwner,
  callPlan,
  createArgs,
  planTx,
  readPlanTasks,
  seedTask,
  taskItem,
} from './__fixtures__/plan.js';
import {
  callRuntime,
  expectRuntimeRefused,
  readProposals,
  readRuns,
  seedCheck,
  seedRunning,
  sha256,
} from './__fixtures__/repo-checks.js';

const U = fixture('ZA');
const AGENT = fixture('ZC');
const EMPTY_SHA = '';
const UNRESOLVED = { script_text: '', script_sha256: EMPTY_SHA };

type Row = Record<string, unknown>;
interface Plan {
  plan: string;
  task: string;
}

/** A plan of AGENT with t1 and t2 started in wave 1. */
async function start(c: pg.Client): Promise<Plan> {
  const task = await seedTask(c, U, AGENT);
  const args = createArgs({ tasks: [taskItem('t1'), taskItem('t2')] });
  const res = await callPlan(c, U, 'create', task, args);
  await callPlan(c, U, 'task_set', task, { plan: res.plan.id, op: 'start', ids: ['t1', 't2'] });
  return { plan: res.plan.id, task };
}

const check = (id: string): Row => ({ id, tier: 'fast', command: `pnpm ${id}`, timeout_s: 600 });

const resolved = (id: string, text = `run ${id}`): Row => ({
  id,
  script_text: text,
  script_sha256: sha256(text),
});

const unresolved = (id: string): Row => ({ id, ...UNRESOLVED });

async function resolveRun(c: pg.Client, p: Plan, checks: Row[]): Promise<string> {
  const id = randomUlid();
  const ids = { id, agentId: AGENT, planId: p.plan };
  await seedRunning(c, U, ids, { kind: 'resolve', args: checks });
  return id;
}

/** A running verify run of wave 1 over t1 and t2. */
async function verifyRun(c: pg.Client, p: Plan): Promise<string> {
  const id = randomUlid();
  await seedRunning(c, U, { id, agentId: AGENT, planId: p.plan }, { task_ids: ['t1', 't2'] });
  return id;
}

/** One attempt of a check that passed; `extra` overrides fields. */
const result = (id: string, extra: Row = {}): Row => ({
  check_id: id,
  attempt: 1,
  tier: 'fast',
  command: 'pnpm test',
  exit_code: 0,
  duration_ms: 1000,
  timed_out: false,
  ran: true,
  script_changed: false,
  script_text: null,
  script_sha256: null,
  output_tail: 'ok',
  tests: [],
  ...extra,
});

/** A result whose script could not be resolved: it never ran. */
const notResolved = (id: string, extra: Row = {}): Row =>
  result(id, {
    ran: false,
    exit_code: null,
    duration_ms: null,
    script_changed: true,
    ...UNRESOLVED,
    ...extra,
  });

const verifyFinish = (c: pg.Client, run: string, results: Row[]): Promise<Row> =>
  callRuntime(c, U, 'verify_finish', [run, results, { unmerged_task_ids: [] }]);

const count = async (c: pg.Client, sql: string, id: string): Promise<number> =>
  (await asOwner<{ n: number }>(c, U, sql, [id]))[0]!.n;

const attempts = (c: pg.Client, p: Plan): Promise<number> =>
  count(c, 'SELECT count(*)::int AS n FROM runtime.plan_attempt WHERE plan_id = $1', p.plan);

describe.skipIf(!dbUrl)('plan unresolved scripts (0194, 0195, integration)', () => {
  it('reports an unresolved check in script_unresolved and classifies the others', () =>
    planTx(async (c) => {
      const p = await start(c);
      const checks = [check('a'), check('b'), check('c')];
      const id = await resolveRun(c, p, checks);
      const scripts = [resolved('c'), unresolved('b'), resolved('a')];
      expect(await callRuntime(c, U, 'checks_finish', [id, scripts])).toEqual({
        approved: [],
        rejected: [],
        pending: [],
        proposed: ['a', 'c'],
        script_unresolved: ['b'],
      });
      expect((await readProposals(c, U)).map((r) => r['check_id'])).toEqual(['a', 'c']);
      const row = (await readRuns(c, U, p.plan)).find((r) => r['id'] === id)!;
      expect(row['state']).toBe('passed');
    }));

  it('files no proposal when every check is unresolved, and always returns the key', () =>
    planTx(async (c) => {
      const p = await start(c);
      const id = await resolveRun(c, p, [check('a')]);
      expect(await callRuntime(c, U, 'checks_finish', [id, [unresolved('a')]])).toEqual({
        approved: [],
        rejected: [],
        pending: [],
        proposed: [],
        script_unresolved: ['a'],
      });
      expect(await readProposals(c, U)).toEqual([]);
      const ok = await resolveRun(c, p, [check('z')]);
      const res = await callRuntime<Row>(c, U, 'checks_finish', [ok, [resolved('z')]]);
      expect(res['script_unresolved']).toEqual([]);
    }));

  it('refuses an empty sha256 with a non-empty text, and a set that misses a check', () =>
    planTx(async (c) => {
      const p = await start(c);
      const id = await resolveRun(c, p, [check('a'), check('b')]);
      const finish = (scripts: unknown): { fn: 'checks_finish'; args: unknown[] } => ({
        fn: 'checks_finish',
        args: [id, scripts],
      });
      const half = { id: 'a', script_text: 'run a', script_sha256: EMPTY_SHA };
      await expectRuntimeRefused(c, U, finish([half, resolved('b')]), 'plan_invalid');
      await expectRuntimeRefused(c, U, finish([unresolved('a')]), 'plan_invalid');
      await expectRuntimeRefused(c, U, finish([unresolved('a'), unresolved('c')]), 'plan_invalid');
      await expectRuntimeRefused(
        c,
        U,
        finish([resolved('a', ''), { id: 'b', script_text: 'x' }]),
        'plan_invalid',
      );
      expect(await readProposals(c, U)).toEqual([]);
      const row = (await readRuns(c, U, p.plan)).find((r) => r['id'] === id)!;
      expect(row['state']).toBe('running');
    }));

  it('files no proposal for an unresolved result of an approved check and does not pass the run', () =>
    planTx(async (c) => {
      await seedCheck(c, U, { paths: ['src/'] });
      const p = await start(c);
      const run = await verifyRun(c, p);
      const res = await verifyFinish(c, run, [notResolved('unit')]);
      expect(res).toMatchObject({ passed: false, done: [], run_passed: false, changed: ['unit'] });
      expect(res['attempts']).toEqual({ t1: 0, t2: 0 });
      expect(await attempts(c, p)).toBe(0);
      expect(await readProposals(c, U)).toEqual([]);
      const row = (await readRuns(c, U, p.plan)).find((r) => r['id'] === run)!;
      expect(row['state']).toBe('failed');
      expect((await readPlanTasks(c, U, p.plan)).map((t) => t['status'])).toEqual([
        'started',
        'started',
      ]);
      const rows = await asOwner(c, U, 'SELECT * FROM runtime.verify_result WHERE run_id = $1', [
        run,
      ]);
      expect(rows).toMatchObject([{ check_id: 'unit', ran: false, script_changed: true }]);
    }));

  it('does not pass a run whose other checks passed beside an unresolved one', () =>
    planTx(async (c) => {
      await seedCheck(c, U, { paths: ['src/'] });
      const p = await start(c);
      const run = await verifyRun(c, p);
      const res = await verifyFinish(c, run, [result('lint'), notResolved('unit')]);
      expect(res).toMatchObject({ passed: false, run_passed: false });
      expect(await attempts(c, p)).toBe(0);
      expect(await readProposals(c, U)).toEqual([]);
    }));

  it('refuses an unresolved pair unless script_changed is true and ran is false', () =>
    planTx(async (c) => {
      const p = await start(c);
      const run = await verifyRun(c, p);
      const bad: Row[][] = [
        [notResolved('unit', { ran: true, exit_code: 0 })],
        [notResolved('unit', { script_changed: false })],
        [notResolved('unit', { script_text: 'x' })],
        [notResolved('unit', { script_text: null })],
        [result('unit', { script_text: '', script_sha256: '' })],
      ];
      for (const results of bad) {
        const call = {
          fn: 'verify_finish' as const,
          args: [run, results, { unmerged_task_ids: [] }],
        };
        await expectRuntimeRefused(c, U, call, 'plan_invalid');
      }
    }));

  it('keeps a resolved empty script behaving as before: a changed one is proposed', () =>
    planTx(async (c) => {
      await seedCheck(c, U, { paths: ['src/'] });
      const p = await start(c);
      const run = await verifyRun(c, p);
      const empty = { script_text: '', script_sha256: sha256('') };
      const res = await verifyFinish(c, run, [notResolved('unit', empty)]);
      expect(res).toMatchObject({ passed: false, changed: ['unit'] });
      expect(await attempts(c, p)).toBe(0);
      expect(await readProposals(c, U)).toMatchObject([
        { check_id: 'unit', script_text: '', script_sha256: sha256(''), source: 'changed' },
      ]);
      const ok = await verifyRun(c, p);
      const passed = await verifyFinish(c, ok, [
        result('unit', { ...empty, script_changed: false }),
      ]);
      expect(passed).toMatchObject({ passed: true, run_passed: true });
      expect(await readProposals(c, U)).toHaveLength(1);
    }));
});
