import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import { migrationsDir } from './migrate.js';
import {
  dbUrl,
  expectDenied,
  fixture,
  PG_INSUFFICIENT_PRIVILEGE,
  randomUlid,
  reapplyMigrationSql,
} from './__fixtures__/db.js';
import {
  asOwner,
  asRole,
  callPlan,
  createArgs,
  planTx,
  readPlanTasks,
  seedTask,
  setTaskStatus,
  taskItem,
} from './__fixtures__/plan.js';
import {
  callRuntime,
  checkHash,
  COMMIT,
  expectRuntimeRefused,
  readProposals,
  readRuns,
  seedCheck,
  seedRepoSetting,
  seedRunning,
  sha256,
} from './__fixtures__/repo-checks.js';

const MIGRATION_FILE = '0195_plan_verify_finish.sql';
const U = fixture('VA');
const OTHER_USER = fixture('VB');
const AGENT = fixture('VC');
const OTHER_AGENT = fixture('VD');
const MAX_TESTS = 2000;
const MAX_TAIL = 65536;
const NO_CHECKS = '(no checks: the user set this repository to have none)';

type Row = Record<string, unknown>;
interface Run {
  plan: string;
  run: string;
}
interface Answer {
  passed: boolean;
  done: string[];
  attempts: Record<string, number>;
  escalate: boolean;
  run_passed: boolean;
  unmerged: string[];
  changed: string[];
  plan: { id: string };
}

/**
 * A plan of `agent` with t1 and t2 started in wave 1 and t3 open in wave 2, and a running verify
 * run of wave 1 over t1 and t2 with `args`.
 */
async function start(c: pg.Client, args: Row = {}, agent = AGENT): Promise<Run> {
  const task = await seedTask(c, U, agent);
  const tasks = [taskItem('t1'), taskItem('t2'), taskItem('t3', { wave: 2 })];
  const res = await callPlan(c, U, 'create', task, createArgs({ tasks }));
  await callPlan(c, U, 'task_set', task, { plan: res.plan.id, op: 'start', ids: ['t1', 't2'] });
  const run = randomUlid();
  const ids = { id: run, agentId: agent, planId: res.plan.id };
  await seedRunning(c, U, ids, { args, task_ids: ['t1', 't2'] });
  return { plan: res.plan.id, run };
}

/** One attempt of a check that passed in 12.3 s unless `extra` says otherwise. */
const result = (id: string, extra: Row = {}): Row => ({
  check_id: id,
  attempt: 1,
  tier: id === 'setup' ? 'setup' : 'fast',
  command: id === 'setup' ? 'pnpm install' : 'pnpm test',
  exit_code: 0,
  duration_ms: 12300,
  timed_out: false,
  ran: true,
  script_changed: false,
  script_text: null,
  script_sha256: null,
  output_tail: 'ok',
  tests: [],
  ...extra,
});

/** A result whose script changed to `text` since it was approved; it did not run. */
const changed = (id: string, text: string): Row =>
  result(id, {
    ran: false,
    exit_code: null,
    duration_ms: null,
    script_changed: true,
    script_text: text,
    script_sha256: sha256(text),
  });

const finish = (c: pg.Client, r: Run, results: Row[], unmerged: string[] = []): Promise<Answer> =>
  callRuntime<Answer>(c, U, 'verify_finish', [r.run, results, { unmerged_task_ids: unmerged }]);

const refuse = (c: pg.Client, r: Run, results: unknown, facts: unknown, code: string) =>
  expectRuntimeRefused(c, U, { fn: 'verify_finish', args: [r.run, results, facts] }, code);

const rows = (c: pg.Client, table: string, r: Run): Promise<Row[]> => {
  const col = table === 'plan_check' ? 'plan_id' : 'run_id';
  const sql = `SELECT * FROM runtime.${table} WHERE ${col} = $1 ORDER BY 1, 2, 3, 4`;
  return asOwner(c, U, sql, [table === 'plan_check' ? r.plan : r.run]);
};

const statuses = async (c: pg.Client, r: Run): Promise<unknown[]> =>
  (await readPlanTasks(c, U, r.plan)).map((t) => t['status']);

const runOf = async (c: pg.Client, r: Run): Promise<Row> =>
  (await readRuns(c, U, r.plan)).find((x) => x['id'] === r.run)!;

/** A new running verify run of the plan of `r` over t1 and t2, once the run of `r` finished. */
async function again(c: pg.Client, r: Run): Promise<Run> {
  const run = randomUlid();
  await seedRunning(c, U, { id: run, agentId: AGENT, planId: r.plan }, { task_ids: ['t1', 't2'] });
  return { plan: r.plan, run };
}

/** Expects a failed run that added no attempt and left t1 and t2 started. */
async function expectNoAttempt(c: pg.Client, r: Run, res: Answer): Promise<void> {
  expect(res).toMatchObject({ passed: false, done: [], escalate: false, run_passed: false });
  expect(res.attempts).toEqual({ t1: 0, t2: 0 });
  expect(await statuses(c, r)).toEqual(['started', 'started', 'open']);
  expect((await runOf(c, r))['state']).toBe('failed');
}

describe.skipIf(!dbUrl)('plan verify finish (0195, integration)', () => {
  it('passes the started tasks and writes runtime-sourced checks, none for setup', () =>
    planTx(async (c) => {
      const r = await start(c);
      const tests = [{ name: 'parses', duration_ms: 4, outcome: 'passed' }];
      const res = await finish(c, r, [result('setup'), result('unit', { tests })]);
      expect(res).toMatchObject({ passed: true, done: ['t1', 't2'], run_passed: true });
      expect(res).toMatchObject({ unmerged: [], changed: [], plan: { id: r.plan } });
      expect(await statuses(c, r)).toEqual(['done', 'done', 'open']);
      const checks = await rows(c, 'plan_check', r);
      expect(checks).toHaveLength(1);
      expect(checks[0]).toMatchObject({
        scope: 'wave',
        wave: 1,
        commit_sha: COMMIT,
        command: 'pnpm test',
        exit_code: 0,
        summary: 'passed in 12.3 s',
        source: 'runtime',
        tainted: false,
      });
      const results = await rows(c, 'verify_result', r);
      expect(results.map((x) => [x['check_id'], x['tainted'], x['output_tail']])).toEqual([
        ['setup', true, 'ok'],
        ['unit', true, 'ok'],
      ]);
      expect(await rows(c, 'verify_test', r)).toMatchObject([{ seq: 1, name: 'parses' }]);
      expect(await runOf(c, r)).toMatchObject({ state: 'passed', error: null });
      expect((await runOf(c, r))['finished_at']).not.toBeNull();
    }));

  it('adds one verify_failed attempt per task when a check fails', () =>
    planTx(async (c) => {
      const r = await start(c);
      const res = await finish(c, r, [result('unit', { exit_code: 1, duration_ms: 4000 })]);
      expect(res).toMatchObject({ passed: false, done: [], run_passed: false });
      expect(res.attempts).toEqual({ t1: 1, t2: 1 });
      expect(await statuses(c, r)).toEqual(['started', 'started', 'open']);
      const [check] = await rows(c, 'plan_check', r);
      expect(check).toMatchObject({ exit_code: 1, summary: 'failed (exit 1) in 4.0 s' });
      expect((await runOf(c, r))['state']).toBe('failed');
    }));

  it('marks a second attempt that passes as flaky and passes the run', () =>
    planTx(async (c) => {
      const r = await start(c);
      const results = [result('unit', { exit_code: 1 }), result('unit', { attempt: 2 })];
      expect(await finish(c, r, results)).toMatchObject({ passed: true, run_passed: true });
      const flaky = (await rows(c, 'verify_result', r)).map((x) => [x['attempt'], x['flaky']]);
      expect(flaky).toEqual([
        [1, false],
        [2, true],
      ]);
      const [check] = await rows(c, 'plan_check', r);
      expect(check!['summary']).toBe('passed on the second run (flaky)');
    }));

  it('fails on a changed check script and files one pending proposal, twice called', () =>
    planTx(async (c) => {
      await seedCheck(c, U, { paths: ['src/'] });
      const r = await start(c);
      const res = await finish(c, r, [changed('unit', 'pnpm vitest')]);
      await expectNoAttempt(c, r, res);
      expect(res.changed).toEqual(['unit']);
      const [check] = await rows(c, 'plan_check', r);
      expect(check).toMatchObject({
        exit_code: -1,
        summary: 'not run: its script changed since it was approved',
      });
      await finish(c, await again(c, r), [changed('unit', 'pnpm vitest')]);
      const hash = { tier: 'fast', command: 'pnpm test', sha: sha256('pnpm vitest'), timeout: 600 };
      expect(await readProposals(c, U)).toMatchObject([
        {
          approval_hash: await checkHash(c, hash),
          check_id: 'unit',
          script_text: 'pnpm vitest',
          script_sha256: sha256('pnpm vitest'),
          paths: ['src/'],
          state: 'pending',
          source: 'changed',
          plan_id: r.plan,
          tainted: true,
        },
      ]);
    }));

  it('files a changed setup script as a proposal and adds no attempt', () =>
    planTx(async (c) => {
      await seedCheck(c, U);
      await seedCheck(c, U, { id: 'setup', tier: 'setup', command: 'pnpm install' });
      const r = await start(c);
      const notRun = result('unit', { ran: false, exit_code: null });
      await expectNoAttempt(c, r, await finish(c, r, [changed('setup', 'pnpm i'), notRun]));
      expect((await readProposals(c, U)).map((p) => [p['check_id'], p['tier']])).toEqual([
        ['setup', 'setup'],
      ]);
    }));

  it('adds no attempt when setup failed, even with a failed check, or timed out', () =>
    planTx(async (c) => {
      const r = await start(c);
      const res = await finish(c, r, [
        result('setup', { exit_code: 2 }),
        result('unit', { exit_code: 1 }),
      ]);
      await expectNoAttempt(c, r, res);
      const t = await again(c, r);
      await expectNoAttempt(c, t, await finish(c, t, [result('setup', { timed_out: true })]));
    }));

  it('does not pass a run with only a setup check, nor one with nothing', () =>
    planTx(async (c) => {
      const r = await start(c);
      await expectNoAttempt(c, r, await finish(c, r, [result('setup')]));
      expect(await rows(c, 'plan_check', r)).toEqual([]);
      const t = await again(c, r);
      await expectNoAttempt(c, t, await finish(c, t, []));
    }));

  it('keeps the first 2000 tests of a check and cuts its output tail', () =>
    planTx(async (c) => {
      const r = await start(c);
      const tests = Array.from({ length: MAX_TESTS + 1 }, (_, i) => ({
        name: `t${i}`,
        outcome: 'passed',
      }));
      await finish(c, r, [result('unit', { tests, output_tail: 'x'.repeat(MAX_TAIL + 1) })]);
      const sql =
        'SELECT count(*)::int AS n, max(seq) AS m FROM runtime.verify_test WHERE run_id = $1';
      expect(await asOwner(c, U, sql, [r.run])).toEqual([{ n: MAX_TESTS, m: MAX_TESTS }]);
      const [row] = await rows(c, 'verify_result', r);
      expect((row!['output_tail'] as string).length).toBe(MAX_TAIL);
    }));

  it('refuses a wrong script sha256 and results out of shape', () =>
    planTx(async (c) => {
      const r = await start(c);
      const facts = { unmerged_task_ids: [] };
      const bad: unknown[] = [
        [{ ...changed('unit', 'a'), script_sha256: sha256('b') }],
        [result('unit', { script_text: 'a' })],
        [result('unit', { script_sha256: sha256('a') })],
        [result('unit', { attempt: 3 })],
        [result('unit', { attempt: 2 })],
        [result('unit'), result('unit')],
        [result('unit', { tests: [{ name: '', outcome: 'passed' }] })],
        [result('unit', { extra: true })],
        [result('Unit')],
        {},
      ];
      for (const results of bad) await refuse(c, r, results, facts, 'plan_invalid');
      const many = Array.from({ length: 35 }, (_, i) => result(`c${i}`));
      await refuse(c, r, many, facts, 'plan_cap');
      expect(await rows(c, 'verify_result', r)).toEqual([]);
    }));

  it('leaves an unmerged task started while its sibling is done', () =>
    planTx(async (c) => {
      const r = await start(c);
      const res = await finish(c, r, [result('unit')], ['t2']);
      expect(res).toMatchObject({ passed: true, done: ['t1'], unmerged: ['t2'] });
      expect(await statuses(c, r)).toEqual(['done', 'started', 'open']);
    }));

  it('refuses unmerged ids outside the run and facts out of shape', () =>
    planTx(async (c) => {
      const r = await start(c);
      for (const facts of [{ unmerged_task_ids: ['t3'] }, { unmerged_task_ids: [1] }, {}]) {
        await refuse(c, r, [result('unit')], facts, 'plan_invalid');
      }
      expect(await statuses(c, r)).toEqual(['started', 'started', 'open']);
    }));

  it('does not touch a task that left started since the request', () =>
    planTx(async (c) => {
      const r = await start(c);
      await setTaskStatus(c, U, r.plan, 't2', 'blocked');
      const res = await finish(c, r, [result('unit', { exit_code: 1 })]);
      expect(res.attempts).toEqual({ t1: 1 });
      const t = await again(c, r);
      expect(await finish(c, t, [result('unit')])).toMatchObject({ done: ['t1'] });
      expect(await statuses(c, r)).toEqual(['done', 'blocked', 'open']);
    }));

  it('passes a zero-check run while the repository still has no checks', () =>
    planTx(async (c) => {
      await seedRepoSetting(c, U);
      const r = await start(c, { no_checks: true });
      await refuse(c, r, [result('unit')], { unmerged_task_ids: [] }, 'plan_invalid');
      const res = await finish(c, r, []);
      expect(res).toMatchObject({ passed: true, done: ['t1', 't2'], run_passed: true });
      expect(await rows(c, 'plan_check', r)).toMatchObject([
        { command: NO_CHECKS, exit_code: 0, summary: '', source: 'runtime', tainted: false },
      ]);
      expect(await statuses(c, r)).toEqual(['done', 'done', 'open']);
      expect((await runOf(c, r))['state']).toBe('passed');
    }));

  it('fails a zero-check run when the setting was switched off and applies nothing', () =>
    planTx(async (c) => {
      await seedRepoSetting(c, U, false);
      const r = await start(c, { no_checks: true });
      await expectNoAttempt(c, r, await finish(c, r, []));
      expect(await rows(c, 'plan_check', r)).toEqual([]);
      expect((await runOf(c, r))['error']).toBe('no_checks_changed');
    }));

  it('files one proposal for the same changed script from two plans of one repository', () =>
    planTx(async (c) => {
      await seedCheck(c, U);
      const a = await start(c);
      const b = await start(c, {}, OTHER_AGENT);
      await finish(c, a, [changed('unit', 'pnpm vitest')]);
      await finish(c, b, [changed('unit', 'pnpm vitest')]);
      expect(await readProposals(c, U)).toMatchObject([{ plan_id: a.plan, state: 'pending' }]);
    }));

  it("refuses another user's run, a run not running and a run of another kind", () =>
    planTx(async (c) => {
      const r = await start(c);
      const facts = { unmerged_task_ids: [] };
      const call = { fn: 'verify_finish' as const, args: [r.run, [], facts] };
      await expectRuntimeRefused(c, OTHER_USER, call, 'plan_run_unknown');
      await asOwner(c, U, "UPDATE runtime.verify_run SET kind = 'resolve' WHERE id = $1", [r.run]);
      await refuse(c, r, [], facts, 'plan_run_state');
      await asOwner(c, U, "UPDATE runtime.verify_run SET kind = 'verify', state = 'requested'");
      await refuse(c, r, [], facts, 'plan_run_state');
    }));

  it('lets only runtime_service execute it and nobody the helpers', () =>
    planTx(async (c) => {
      const sql = 'SELECT runtime.plan_verify_finish($1, $2, $3)';
      for (const role of ['agent_worker_plan', 'platform_api_plans']) {
        await asRole(c, role, U);
        await expectDenied(c, sql, [randomUlid(), '[]', '{}'], PG_INSUFFICIENT_PRIVILEGE);
      }
      await asRole(c, 'runtime_service', U);
      const helpers = [
        "SELECT runtime.plan_verify_rows('[]')",
        "SELECT runtime.plan_verify_valid('[]')",
        "SELECT runtime.plan_verify_result_ok('{}')",
        'SELECT runtime.plan_verify_summary(true, false, false, false, 0, 1)',
      ];
      for (const h of helpers) await expectDenied(c, h, [], PG_INSUFFICIENT_PRIVILEGE);
    }));

  it('re-applies twice over the old plan_verify_rows row type in one transaction', () =>
    planTx(async (c) => {
      await c.query(`DROP FUNCTION runtime.plan_verify_rows(jsonb);
        CREATE FUNCTION runtime.plan_verify_rows(p jsonb) RETURNS TABLE (check_id text)
        LANGUAGE sql AS $$ SELECT 'old'::text $$`);
      const sql = readFileSync(resolve(migrationsDir, MIGRATION_FILE), 'utf8');
      await reapplyMigrationSql(c, sql);
      await reapplyMigrationSql(c, sql);
      const r = await start(c);
      expect(await finish(c, r, [result('unit')])).toMatchObject({ run_passed: true });
    }));
});
