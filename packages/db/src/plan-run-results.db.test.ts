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
  taskItem,
} from './__fixtures__/plan.js';
import {
  callRuntime,
  checkHash,
  COMMIT,
  expectRuntimeRefused,
  readProposals,
  readRuns,
  REPO_KEY,
  seedCheck,
  seedProposal,
  seedRun,
  seedRunning,
  sha256,
} from './__fixtures__/repo-checks.js';

const MIGRATION_FILE = '0194_plan_run_results.sql';
const U = fixture('RA');
const OTHER_USER = fixture('RB');
const AGENT = fixture('RC');
const OTHER_COMMIT = 'd'.repeat(40);
const MAX_PENDING = 32;
const MAX_REJECTED = 50;
const API_ROLE = 'platform_api_plans';

type Row = Record<string, unknown>;

/** A plan of AGENT with t1 and t2 started in wave 1; its id. */
async function start(c: pg.Client): Promise<string> {
  const task = await seedTask(c, U, AGENT);
  const args = createArgs({ tasks: [taskItem('t1'), taskItem('t2')] });
  const res = await callPlan(c, U, 'create', task, args);
  await callPlan(c, U, 'task_set', task, { plan: res.plan.id, op: 'start', ids: ['t1', 't2'] });
  return res.plan.id;
}

/** Seeds a run of the plan in `state` and returns its id. */
async function run(c: pg.Client, planId: string, extra: Row = {}): Promise<string> {
  const id = randomUlid();
  await seedRun(c, U, { id, agentId: AGENT, planId }, { state: 'requested', ...extra });
  return id;
}

const check = (id: string, extra: Row = {}): Row => ({
  id,
  tier: 'fast',
  command: `pnpm ${id}`,
  timeout_s: 600,
  ...extra,
});

const resolved = (id: string, text = `run ${id}`): Row => ({
  id,
  script_text: text,
  script_sha256: sha256(text),
});

/** Seeds a running resolve run of `checks` and returns its id. */
async function resolveRun(c: pg.Client, planId: string, checks: Row[]): Promise<string> {
  const id = randomUlid();
  await seedRunning(c, U, { id, agentId: AGENT, planId }, { kind: 'resolve', args: checks });
  return id;
}

const hashOf = (c: pg.Client, x: Row, text: string): Promise<string> =>
  checkHash(c, {
    tier: x['tier'] as string,
    command: x['command'] as string,
    sha: sha256(text),
    timeout: x['timeout_s'] as number,
  });

const attempts = async (c: pg.Client, planId: string): Promise<number> => {
  const sql = 'SELECT count(*)::int AS n FROM runtime.plan_attempt WHERE plan_id = $1';
  return (await asOwner<{ n: number }>(c, U, sql, [planId]))[0]!.n;
};

describe.skipIf(!dbUrl)('plan run results (0194, integration)', () => {
  it('starts a requested run once and answers the stored commit on a second start', () =>
    planTx(async (c) => {
      const plan = await start(c);
      const id = await run(c, plan);
      const first = await callRuntime<Row>(c, U, 'run_start', [id, COMMIT]);
      expect(first).toMatchObject({ state: 'running', commit: COMMIT });
      expect(first['started_at']).not.toBeNull();
      expect(await callRuntime(c, U, 'run_start', [id, OTHER_COMMIT])).toEqual(first);
      expect((await readRuns(c, U, plan))[0]).toMatchObject({
        state: 'running',
        commit_sha: COMMIT,
      });
      for (const bad of ['C'.repeat(40), 'c'.repeat(39), null]) {
        await expectRuntimeRefused(c, U, { fn: 'run_start', args: [id, bad] }, 'plan_invalid');
      }
    }));

  it('refuses to start a finished run', () =>
    planTx(async (c) => {
      const plan = await start(c);
      for (const state of ['passed', 'failed', 'lost']) {
        const id = await run(c, plan, { state });
        await expectRuntimeRefused(c, U, { fn: 'run_start', args: [id, COMMIT] }, 'plan_run_state');
      }
    }));

  it('fails or loses a live run with its error cut, and leaves a finished run alone', () =>
    planTx(async (c) => {
      const plan = await start(c);
      const live = await run(c, plan);
      await callRuntime(c, U, 'run_fail', [live, 'lost', 'e'.repeat(101)]);
      const running = await run(c, plan, { state: 'running', commit_sha: COMMIT });
      await callRuntime(c, U, 'run_fail', [running, 'failed', 'vm gone']);
      const done = await run(c, plan, { state: 'passed' });
      await callRuntime(c, U, 'run_fail', [done, 'failed', 'late']);
      const runs = new Map((await readRuns(c, U, plan)).map((r) => [r['id'], r]));
      expect(runs.get(live)).toMatchObject({ state: 'lost', error: 'e'.repeat(100) });
      expect(runs.get(live)!['finished_at']).not.toBeNull();
      expect(runs.get(running)).toMatchObject({ state: 'failed', error: 'vm gone' });
      expect(runs.get(done)).toMatchObject({ state: 'passed', error: null, finished_at: null });
      expect(await attempts(c, plan)).toBe(0);
      expect((await readPlanTasks(c, U, plan)).map((t) => t['status'])).toEqual([
        'started',
        'started',
      ]);
      const bad = { fn: 'run_fail' as const, args: [done, 'passed', 'x'] };
      await expectRuntimeRefused(c, U, bad, 'plan_invalid');
    }));

  it('classifies resolved checks as approved, rejected, pending or proposed', () =>
    planTx(async (c) => {
      const plan = await start(c);
      const checks = [check('a'), check('b'), check('c'), check('d', { paths: ['src/'] })];
      await seedCheck(c, U, {
        id: 'a',
        command: 'pnpm a',
        script_sha256: sha256('run a'),
        approval_hash: await hashOf(c, checks[0]!, 'run a'),
      });
      const proposal = async (x: Row, state: string): Promise<unknown> =>
        seedProposal(c, U, AGENT, {
          check_id: x['id'],
          command: x['command'],
          state,
          approval_hash: await hashOf(c, x, `run ${String(x['id'])}`),
        });
      await proposal(checks[1]!, 'rejected');
      await proposal(checks[2]!, 'pending');
      const id = await resolveRun(c, plan, checks);
      const scripts = [resolved('d', ''), resolved('c'), resolved('b'), resolved('a')];
      expect(await callRuntime(c, U, 'checks_finish', [id, scripts])).toEqual({
        approved: ['a'],
        rejected: ['b'],
        pending: ['c'],
        proposed: ['d'],
        script_unresolved: [],
      });
      const filed = (await readProposals(c, U)).find((p) => p['check_id'] === 'd');
      expect(filed).toMatchObject({
        approval_hash: await hashOf(c, checks[3]!, ''),
        tier: 'fast',
        command: 'pnpm d',
        script_text: '',
        script_sha256: sha256(''),
        paths: ['src/'],
        affected_command: null,
        report_path: null,
        timeout_s: 600,
        state: 'pending',
        source: 'proposed',
        agent_id: AGENT,
        plan_id: plan,
        tainted: true,
      });
      const row = (await readRuns(c, U, plan)).find((r) => r['id'] === id)!;
      expect(row['state']).toBe('passed');
      expect(row['finished_at']).not.toBeNull();
    }));

  it('refuses a check whose hash belongs to another check id, or repeats in the run', () =>
    planTx(async (c) => {
      const plan = await start(c);
      const a = check('a');
      const b = { ...check('b'), command: 'pnpm a' };
      const hash = await hashOf(c, a, 'run a');
      expect(await hashOf(c, b, 'run a')).toBe(hash);
      const scripts = [resolved('a'), resolved('b', 'run a')];
      const twin = await resolveRun(c, plan, [a, b]);
      await expectRuntimeRefused(
        c,
        U,
        { fn: 'checks_finish', args: [twin, scripts] },
        'plan_invalid',
      );
      expect(await readProposals(c, U)).toEqual([]);
      const fail = "UPDATE runtime.verify_run SET state = 'failed' WHERE id = $1";
      await asOwner(c, U, fail, [twin]);
      for (const state of ['pending', 'rejected']) {
        await seedProposal(c, U, AGENT, {
          check_id: 'a',
          command: 'pnpm a',
          state,
          approval_hash: hash,
        });
        const id = await resolveRun(c, plan, [b]);
        const call = { fn: 'checks_finish' as const, args: [id, [resolved('b', 'run a')]] };
        await expectRuntimeRefused(c, U, call, 'plan_invalid');
        await asOwner(c, U, 'DELETE FROM runtime.repo_check_proposal');
        await asOwner(c, U, fail, [id]);
      }
      await seedCheck(c, U, {
        id: 'a',
        command: 'pnpm a',
        script_sha256: sha256('run a'),
        approval_hash: hash,
      });
      const id = await resolveRun(c, plan, [b]);
      const call = { fn: 'checks_finish' as const, args: [id, [resolved('b', 'run a')]] };
      await expectRuntimeRefused(c, U, call, 'plan_invalid');
      expect(await readProposals(c, U)).toEqual([]);
    }));

  it('keeps the newest 50 rejected proposals and still refuses the newest as rejected', () =>
    planTx(async (c) => {
      const plan = await start(c);
      const z = check('z');
      const zHash = await hashOf(c, z, 'run z');
      const fillers = Array.from(
        { length: MAX_REJECTED + 1 },
        (_, i) => `f${String(i).padStart(2, '0')}`,
      );
      for (const id of fillers) {
        await seedProposal(c, U, AGENT, { check_id: id, approval_hash: sha256(id) });
      }
      await seedProposal(c, U, AGENT, { check_id: 'z', command: 'pnpm z', approval_hash: zHash });
      const reject = async (hashes: string[]): Promise<void> => {
        await asRole(c, API_ROLE, U);
        const sql = 'SELECT runtime.repo_check_decide($1, $2::text[], $3::text[])';
        await c.query(sql, [REPO_KEY, [], hashes]);
      };
      await reject(fillers.slice(0, MAX_PENDING).map(sha256));
      const dated = `UPDATE runtime.repo_check_proposal p SET decided_at = now() - interval '1 day'
        + n.i * interval '1 second' FROM (SELECT approval_hash, row_number() OVER (ORDER BY check_id) AS i
        FROM runtime.repo_check_proposal WHERE state = 'rejected') n WHERE p.approval_hash = n.approval_hash`;
      await asOwner(c, U, dated);
      await reject([...fillers.slice(MAX_PENDING).map(sha256), zHash]);
      const kept = (await readProposals(c, U)).filter((p) => p['state'] === 'rejected');
      expect(kept).toHaveLength(MAX_REJECTED);
      const ids = kept.map((p) => p['check_id']);
      expect(ids).not.toContain('f00');
      expect(ids).not.toContain('f01');
      expect(ids).toContain('f02');
      const id = await resolveRun(c, plan, [z]);
      expect(
        await callRuntime(c, U, 'checks_finish', [id, [resolved('z', 'run z')]]),
      ).toMatchObject({
        rejected: ['z'],
      });
    }));

  it('refuses a wrong sha256 and resolved ids that do not match the checks', () =>
    planTx(async (c) => {
      const plan = await start(c);
      const id = await resolveRun(c, plan, [check('a'), check('b')]);
      const finish = (scripts: unknown): { fn: 'checks_finish'; args: unknown[] } => ({
        fn: 'checks_finish',
        args: [id, scripts],
      });
      const bad: unknown[] = [
        [resolved('a'), { ...resolved('b'), script_sha256: sha256('other') }],
        [resolved('a')],
        [resolved('a'), resolved('b'), resolved('c')],
        [resolved('a'), resolved('a'), resolved('b')],
        [resolved('a'), { ...resolved('b'), extra: 1 }],
        [resolved('a'), { id: 'b', script_text: null, script_sha256: sha256('') }],
        [resolved('a'), resolved('b', 'x'.repeat(16385))],
        {},
      ];
      for (const scripts of bad) await expectRuntimeRefused(c, U, finish(scripts), 'plan_invalid');
      expect(await readProposals(c, U)).toEqual([]);
      const verify = await run(c, plan, { state: 'passed' });
      const wrong = { fn: 'checks_finish' as const, args: [verify, [resolved('a')]] };
      await expectRuntimeRefused(c, U, wrong, 'plan_run_state');
      await callRuntime(c, U, 'checks_finish', [id, [resolved('a'), resolved('b')]]);
      await expectRuntimeRefused(c, U, finish([resolved('a'), resolved('b')]), 'plan_run_state');
    }));

  it('refuses with plan_cap when the repository holds 32 pending proposals', () =>
    planTx(async (c) => {
      const plan = await start(c);
      for (let i = 0; i < MAX_PENDING - 1; i += 1) {
        const approval_hash = sha256(`p${i}`);
        await seedProposal(c, U, AGENT, { approval_hash, check_id: `p${i}` });
      }
      const id = await resolveRun(c, plan, [check('a'), check('b')]);
      const call = { fn: 'checks_finish' as const, args: [id, [resolved('a'), resolved('b')]] };
      await expectRuntimeRefused(c, U, call, 'plan_cap');
      await seedProposal(c, U, AGENT, { approval_hash: sha256('x'), state: 'rejected' });
      await asOwner(c, U, "UPDATE runtime.verify_run SET state = 'failed' WHERE id = $1", [id]);
      const one = await resolveRun(c, plan, [check('a')]);
      expect(await callRuntime(c, U, 'checks_finish', [one, [resolved('a')]])).toMatchObject({
        proposed: ['a'],
      });
      expect((await readProposals(c, U)).filter((p) => p['state'] === 'pending')).toHaveLength(
        MAX_PENDING,
      );
    }));

  it("answers plan_run_unknown for another user's run and without a user", () =>
    planTx(async (c) => {
      const plan = await start(c);
      const id = await run(c, plan, { state: 'running', commit_sha: COMMIT });
      const calls = [
        { fn: 'run_start' as const, args: [id, COMMIT] },
        { fn: 'run_fail' as const, args: [id, 'lost', 'x'] },
        { fn: 'checks_finish' as const, args: [id, []] },
        { fn: 'verify_finish' as const, args: [id, [], { unmerged_task_ids: [] }] },
      ];
      for (const x of calls) {
        await expectRuntimeRefused(c, OTHER_USER, x, 'plan_run_unknown');
        await expectRuntimeRefused(c, '', x, 'plan_run_unknown');
        await expectRuntimeRefused(
          c,
          U,
          { ...x, args: [randomUlid(), ...x.args.slice(1)] },
          'plan_run_unknown',
        );
      }
      expect((await readRuns(c, U, plan))[0]).toMatchObject({ state: 'running', error: null });
    }));

  it('lets only runtime_service execute the four functions and nobody the helpers', () =>
    planTx(async (c) => {
      const calls = [
        ['plan_run_start', [randomUlid(), COMMIT]],
        ['plan_run_fail', [randomUlid(), 'lost', 'x']],
        ['plan_checks_finish', [randomUlid(), '[]']],
        ['plan_verify_finish', [randomUlid(), '[]', '{}']],
      ] as const;
      for (const role of ['agent_worker_plan', 'platform_api_plans']) {
        await asRole(c, role, U);
        for (const [fn, args] of calls) {
          const marks = args.map((_, i) => `$${i + 1}`).join(', ');
          await expectDenied(
            c,
            `SELECT runtime.${fn}(${marks})`,
            [...args],
            PG_INSUFFICIENT_PRIVILEGE,
          );
        }
      }
      await asRole(c, 'runtime_service', U);
      const helpers = [
        "SELECT runtime.plan_sha256('x')",
        'SELECT runtime.plan_run_lock(NULL, false)',
        "SELECT runtime.plan_resolved_ok('[]', '[]')",
        "SELECT runtime.repo_check_hash('a', 'a', 'a', 'a', 'a', 1)",
      ];
      for (const sql of helpers) await expectDenied(c, sql, [], PG_INSUFFICIENT_PRIVILEGE);
    }));

  it('re-applies twice in one transaction', () =>
    planTx(async (c) => {
      const sql = readFileSync(resolve(migrationsDir, MIGRATION_FILE), 'utf8');
      await reapplyMigrationSql(c, sql);
      await reapplyMigrationSql(c, sql);
      const plan = await start(c);
      const id = await run(c, plan);
      expect(await callRuntime(c, U, 'run_start', [id, COMMIT])).toMatchObject({
        state: 'running',
      });
    }));
});
