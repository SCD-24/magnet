import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import { migrationsDir } from './migrate.js';
import {
  asTenant,
  dbUrl,
  expectDenied,
  fixture,
  PG_INSUFFICIENT_PRIVILEGE,
  PG_UNIQUE_VIOLATION,
  randomUlid,
  reapplyMigrationSql,
} from './__fixtures__/db.js';
import { PLAN_ROLE, planTx } from './__fixtures__/plan.js';

const FILE = '0192_repo_checks_verify_runs.sql';
const PG_CHECK_VIOLATION = '23514';
const U = fixture('RA');
const OTHER = fixture('RB');
const AGENT = fixture('RC');
const REPO = 'git.example.org/team/app';
const SHA256 = 'a'.repeat(64);
const COMMIT = 'b'.repeat(40);
const TABLES = ['repo_check', 'repo_check_proposal', 'repo_setting', 'verify_run'].concat([
  'verify_result',
  'verify_test',
]);

type Row = Record<string, unknown>;

/** Runs one statement as the owner of the store under `user`. */
async function own(
  c: pg.Client,
  user: string,
  sql: string,
  params: unknown[] = [],
): Promise<Row[]> {
  await asTenant(c, user);
  await c.query('RESET ROLE');
  await c.query('SET LOCAL ROLE runtime_owner');
  return (await c.query(sql, params)).rows;
}

/** Inserts `row` into runtime.`table` as the owner and returns the inserted row. */
function insert(c: pg.Client, user: string, table: string, row: Row): Promise<Row[]> {
  const cols = Object.keys(row);
  const marks = cols.map((_, i) => `$${i + 1}`).join(', ');
  const values = cols.map((k) => {
    const v = row[k];
    return v !== null && typeof v === 'object' ? JSON.stringify(v) : v;
  });
  return own(
    c,
    user,
    `INSERT INTO runtime.${table} (${cols.join(', ')}) VALUES (${marks}) RETURNING *`,
    values,
  );
}

const check = (extra: Row = {}): Row => ({
  user_id: U,
  repo_key: REPO,
  id: 'unit',
  tier: 'fast',
  command: 'pnpm test',
  script_sha256: SHA256,
  approval_hash: SHA256,
  timeout_s: 600,
  ...extra,
});
const proposal = (extra: Row = {}): Row => ({
  user_id: U,
  repo_key: REPO,
  approval_hash: SHA256,
  check_id: 'unit',
  tier: 'fast',
  command: 'pnpm test',
  script_sha256: SHA256,
  timeout_s: 600,
  agent_id: AGENT,
  ...extra,
});
const run = (id: string, planId: string, extra: Row = {}): Row => ({
  id,
  user_id: U,
  agent_id: AGENT,
  plan_id: planId,
  kind: 'verify',
  ...extra,
});
const result = (runId: string, extra: Row = {}): Row => ({
  run_id: runId,
  user_id: U,
  check_id: 'unit',
  attempt: 1,
  tier: 'fast',
  command: 'pnpm test',
  ...extra,
});
const testRow = (runId: string, extra: Row = {}): Row => ({
  run_id: runId,
  user_id: U,
  check_id: 'unit',
  seq: 1,
  name: 'works',
  outcome: 'passed',
  ...extra,
});

/** Seeds a plan of `user` and returns its id. */
async function seedPlan(c: pg.Client, user = U): Promise<string> {
  const id = randomUlid();
  await insert(c, user, 'plan', {
    id,
    user_id: user,
    agent_id: AGENT,
    repo_key: REPO,
    repo_label: 'team/app',
    request: 'Fix it.',
    goal: 'It is fixed.',
  });
  return id;
}

/** Seeds a plan, a finished run, one result and one test row. */
async function seedRun(c: pg.Client): Promise<{ plan: string; run: string }> {
  const plan = await seedPlan(c);
  const runId = randomUlid();
  await insert(c, U, 'verify_run', run(runId, plan, { state: 'passed' }));
  await insert(c, U, 'verify_result', result(runId));
  await insert(c, U, 'verify_test', testRow(runId));
  return { plan, run: runId };
}

const count = async (c: pg.Client, table: string): Promise<number> =>
  Number((await own(c, U, `SELECT count(*) AS n FROM runtime.${table}`))[0]!['n']);

type Case = [string, Row];
type Bad = [table: string, name: string, build: (c: pg.Client) => Promise<Row>];
const long = (n: number): string => 'x'.repeat(n);
const checkCases: Case[] = [
  ['repo_key empty', { repo_key: '' }],
  ['tier', { tier: 'medium' }],
  ['command empty', { command: '' }],
  ['command too long', { command: long(1001) }],
  ['script_text too long', { script_text: long(16385) }],
  ['script_sha256 upper hex', { script_sha256: 'A'.repeat(64) }],
  ['approval_hash', { approval_hash: 'xyz' }],
  ['paths not an array', { paths: { a: 1 } }],
  ['paths over 32', { paths: Array.from({ length: 33 }, (_, i) => `p${i}`) }],
  ['paths item over 300', { paths: [long(301)] }],
  ['affected_command too long', { affected_command: long(1001) }],
  ['report_path dotdot', { report_path: 'out/../x.xml' }],
  ['report_path absolute', { report_path: '/etc/x.xml' }],
  ['report_path too long', { report_path: long(301) }],
  ['timeout zero', { timeout_s: 0 }],
  ['timeout over 7200', { timeout_s: 7201 }],
];
const runCases: Case[] = [
  ['kind', { kind: 'other' }],
  ['scope', { scope: 'all' }],
  ['state', { state: 'done' }],
  ['commit_sha short', { commit_sha: 'abc' }],
  ['error too long', { error: long(101) }],
  ['task_ids not an array', { task_ids: {} }],
  ['repo_path no tilde', { repo_path: '/home/a/b' }],
  ['repo_path dotdot', { repo_path: '~/a/../b' }],
  ['repo_path empty segment', { repo_path: '~/a//b' }],
  ['repo_path backslash', { repo_path: '~/a\\b' }],
  ['repo_path space', { repo_path: '~/a b' }],
  ['repo_path colon', { repo_path: '~/a:b' }],
  ['repo_path over 1024', { repo_path: `~/${long(1023)}` }],
];
const resultCases: Case[] = [
  ['attempt', { attempt: 3 }],
  ['tier', { tier: 'x' }],
  ['command empty', { command: '' }],
  ['output_tail too long', { output_tail: long(65537) }],
  ['check_id', { check_id: 'A' }],
];
const testCases: Case[] = [
  ['name empty', { name: '' }],
  ['name over 300', { name: long(301) }],
  ['outcome', { outcome: 'flaky' }],
  ['check_id', { check_id: 'A' }],
];
const tag = (table: string, list: Case[], build: (c: pg.Client, x: Row) => Promise<Row>): Bad[] =>
  list.map(([name, x]) => [table, name, (c) => build(c, x)]);
const bad: Bad[] = [
  ...tag('repo_check', [...checkCases, ['id pattern', { id: 'Bad Id' }]], async (_, x) => check(x)),
  ...tag(
    'repo_check_proposal',
    [
      ...checkCases,
      ['check_id pattern', { check_id: '-x' }],
      ['state', { state: 'approved' }],
      ['source', { source: 'other' }],
    ],
    async (_, x) => proposal(x),
  ),
  ...tag('repo_setting', [['repo_key empty', { repo_key: '' }]], async (_, x) => ({
    user_id: U,
    ...x,
  })),
  ...tag('verify_run', runCases, async (c, x) => run(randomUlid(), await seedPlan(c), x)),
  ...tag('verify_result', resultCases, async (c, x) =>
    result((await seedRun(c)).run, { check_id: 'other', ...x }),
  ),
  ...tag('verify_test', testCases, async (c, x) =>
    testRow((await seedRun(c)).run, { seq: 2, ...x }),
  ),
];

describe.skipIf(!dbUrl)('repo checks store migration 0192 (integration)', () => {
  it('forces row level security on every table and hides rows from another user', () =>
    planTx(async (c) => {
      const flags = await own(
        c,
        U,
        `SELECT relname, relrowsecurity, relforcerowsecurity, pg_get_userbyid(relowner) AS owner
           FROM pg_class WHERE relnamespace = 'runtime'::regnamespace AND relname = ANY($1)`,
        [TABLES],
      );
      expect(flags).toHaveLength(TABLES.length);
      for (const f of flags) {
        expect(f).toMatchObject({ relrowsecurity: true, relforcerowsecurity: true });
        expect(f['owner']).toBe('runtime_owner');
      }
      await seedRun(c);
      await insert(c, U, 'repo_check', check());
      await insert(c, U, 'repo_check_proposal', proposal());
      await insert(c, U, 'repo_setting', { user_id: U, repo_key: REPO, no_checks: true });
      for (const t of TABLES) {
        expect(await count(c, t)).toBe(1);
        expect(
          Number((await own(c, OTHER, `SELECT count(*) AS n FROM runtime.${t}`))[0]!['n']),
        ).toBe(0);
      }
    }));

  it.each(bad)('refuses a bad value: %s %s', (table, _name, build) =>
    planTx(async (c) => {
      const row = await build(c);
      await asTenant(c, U);
      await c.query('RESET ROLE');
      await c.query('SET LOCAL ROLE runtime_owner');
      await expectDenied(
        c,
        `INSERT INTO runtime.${table} (${Object.keys(row).join(', ')}) VALUES (${Object.keys(row)
          .map((_, i) => `$${i + 1}`)
          .join(', ')})`,
        Object.values(row).map((v) =>
          v !== null && typeof v === 'object' ? JSON.stringify(v) : v,
        ),
        PG_CHECK_VIOLATION,
      );
    }),
  );

  it('accepts the good boundary values', () =>
    planTx(async (c) => {
      const paths = Array.from({ length: 32 }, () => long(300));
      const ok = { paths, report_path: 'out/r.xml', script_text: long(16384), timeout_s: 7200 };
      await insert(c, U, 'repo_check', check(ok));
      const extra = { repo_path: '~/code/app-1', commit_sha: COMMIT };
      await insert(c, U, 'verify_run', run(randomUlid(), await seedPlan(c), extra));
    }));

  it('allows one setup check per repository and refuses a second', () =>
    planTx(async (c) => {
      await insert(c, U, 'repo_check', check({ id: 'setup', tier: 'setup' }));
      await insert(c, U, 'repo_check', check({ id: 'fast1' }));
      await insert(
        c,
        U,
        'repo_check',
        check({ id: 'setup', tier: 'setup', repo_key: 'other/repo' }),
      );
      await expectDenied(
        c,
        `INSERT INTO runtime.repo_check (user_id, repo_key, id, tier, command, script_sha256,
           approval_hash, timeout_s) VALUES ($1, $2, 'setup2', 'setup', 'x', $3, $3, 900)`,
        [U, REPO, SHA256],
        PG_UNIQUE_VIOLATION,
      );
    }));

  it('allows one live run per plan and refuses a second', () =>
    planTx(async (c) => {
      const plan = await seedPlan(c);
      await insert(c, U, 'verify_run', run(randomUlid(), plan, { state: 'passed' }));
      await insert(c, U, 'verify_run', run(randomUlid(), plan, { state: 'running' }));
      const sql = `INSERT INTO runtime.verify_run (id, user_id, agent_id, plan_id, kind, state)
        VALUES ($1, $2, $3, $4, 'verify', $5)`;
      await expectDenied(c, sql, [randomUlid(), U, AGENT, plan, 'requested'], PG_UNIQUE_VIOLATION);
      await own(c, U, "UPDATE runtime.verify_run SET state = 'failed' WHERE state = 'running'");
      await insert(c, U, 'verify_run', run(randomUlid(), plan, { state: 'requested' }));
    }));

  it('hashes the six inputs with one stable formula', () =>
    planTx(async (c) => {
      const args = ['fast', 'pnpm test', SHA256, 'pnpm test --changed', 'out/r.xml', 600];
      const hash = async (a: unknown[]): Promise<string> =>
        (
          await c.query<{ h: string }>(
            'SELECT runtime.repo_check_hash($1, $2, $3, $4, $5, $6) AS h',
            a,
          )
        ).rows[0]!.h;
      const base = await hash(args);
      expect(base).toMatch(/^[0-9a-f]{64}$/);
      expect(await hash(args)).toBe(base);
      const expected = (
        await c.query<{ h: string }>(
          `SELECT encode(sha256(convert_to(jsonb_build_array($1::text, $2::text, $3::text,
             coalesce($4::text, ''), coalesce($5::text, ''), $6::integer)::text, 'UTF8')), 'hex') AS h`,
          args,
        )
      ).rows[0]!.h;
      expect(base).toBe(expected);
      const changed: unknown[][] = [
        ['slow', ...args.slice(1)],
        [args[0], 'pnpm lint', ...args.slice(2)],
        [...args.slice(0, 2), 'b'.repeat(64), ...args.slice(3)],
        [...args.slice(0, 3), 'other', ...args.slice(4)],
        [...args.slice(0, 4), 'out/s.xml', args[5]],
        [...args.slice(0, 5), 601],
      ];
      for (const a of changed) expect(await hash(a)).not.toBe(base);
      expect(await hash([...args.slice(0, 3), null, null, 600])).toBe(
        await hash([...args.slice(0, 3), '', '', 600]),
      );
    }));

  it('gives agent_worker_plan no privilege on any of the six tables', () =>
    planTx(async (c) => {
      await asTenant(c, U);
      await c.query('RESET ROLE');
      await c.query(`SET LOCAL ROLE ${PLAN_ROLE}`);
      for (const t of TABLES) {
        await expectDenied(c, `SELECT 1 FROM runtime.${t}`, [], PG_INSUFFICIENT_PRIVILEGE);
        await expectDenied(c, `DELETE FROM runtime.${t}`, [], PG_INSUFFICIENT_PRIVILEGE);
      }
      await expectDenied(
        c,
        'INSERT INTO runtime.repo_setting (user_id, repo_key) VALUES ($1, $2)',
        [U, REPO],
        PG_INSUFFICIENT_PRIVILEGE,
      );
      await expectDenied(
        c,
        'SELECT runtime.repo_check_hash($1, $1, $1, $1, $1, 1)',
        ['x'],
        PG_INSUFFICIENT_PRIVILEGE,
      );
    }));

  it('deletes runs, results and tests with their plan', () =>
    planTx(async (c) => {
      const { plan } = await seedRun(c);
      await own(c, U, 'DELETE FROM runtime.plan WHERE id = $1', [plan]);
      for (const t of ['verify_run', 'verify_result', 'verify_test']) {
        expect(await count(c, t)).toBe(0);
      }
    }));

  it('deletes results and tests with their run, and keeps the plan', () =>
    planTx(async (c) => {
      const { run: runId } = await seedRun(c);
      await own(c, U, 'DELETE FROM runtime.verify_run WHERE id = $1', [runId]);
      for (const t of ['verify_result', 'verify_test']) expect(await count(c, t)).toBe(0);
      expect(await count(c, 'plan')).toBe(1);
    }));

  it('keeps a proposal when its plan is gone and re-applies as a no-op', () =>
    planTx(async (c) => {
      const plan = await seedPlan(c);
      await insert(c, U, 'repo_check_proposal', proposal({ plan_id: plan }));
      await own(c, U, 'DELETE FROM runtime.plan WHERE id = $1', [plan]);
      expect(await count(c, 'repo_check_proposal')).toBe(1);
      const sql = readFileSync(resolve(migrationsDir, FILE), 'utf8');
      await c.query('RESET ROLE');
      await reapplyMigrationSql(c, sql);
      await reapplyMigrationSql(c, sql);
      expect(await count(c, 'repo_check_proposal')).toBe(1);
    }));
});
