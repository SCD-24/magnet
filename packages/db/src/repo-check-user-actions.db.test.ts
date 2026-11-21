import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import { migrationsDir } from './migrate.js';
import {
  dbUrl,
  expectDenied,
  fixture,
  NO_TENANT,
  PG_INSUFFICIENT_PRIVILEGE,
  reapplyMigrationSql,
} from './__fixtures__/db.js';
import { readDevSetting } from './__fixtures__/dev-settings.js';
import { oldDevSettingsTx } from './__fixtures__/old-dev-settings.js';
import { asOwner, asRole, PLAN_REFUSAL_STATE, PLAN_ROLE, planTx } from './__fixtures__/plan.js';
import {
  checkHash,
  readProposals,
  REPO_KEY,
  RUNTIME_ROLE,
  seedCheck,
  seedProposal,
  sha256,
} from './__fixtures__/repo-checks.js';

const MIGRATION_FILE = '0196_repo_check_user_actions.sql';
/** Role Platform API calls the user's check actions as. */
const API_ROLE = 'platform_api_plans';
const U = fixture('XA');
const OTHER_USER = fixture('XB');
const AGENT = fixture('XC');
const OTHER_REPO = 'git.example.org/team/other';
const MAX_DECIDED = 32;
const MAX_OTHER = 15;
const TABLES = [
  'repo_check',
  'repo_check_proposal',
  'dev_setting',
  'verify_run',
  'verify_result',
  'verify_test',
];
const DECIDE_SQL = 'SELECT runtime.repo_check_decide($1, $2::text[], $3::text[]) AS r';
const SET_SQL = 'SELECT runtime.repo_check_set($1, $2, $3, $4::jsonb) AS r';
const REMOVE_SQL = 'SELECT runtime.repo_check_remove($1, $2) AS r';
const SETTING_SQL = 'SELECT runtime.repo_setting_set($1, $2) AS r';

type Row = Record<string, unknown>;

interface Proposal {
  id: string;
  tier?: string;
  command?: string;
  timeout?: number;
  text?: string;
  user?: string;
  repo?: string;
  extra?: Row;
}

/** Seeds a pending proposal whose sha256 and approval hash cover its fields; its hash. */
async function propose(c: pg.Client, p: Proposal): Promise<string> {
  const text = p.text ?? `run ${p.id}`;
  const command = p.command ?? `pnpm ${p.id}`;
  const x = { tier: p.tier ?? 'fast', command, timeout: p.timeout ?? 600 };
  const hash = await checkHash(c, { ...x, sha: sha256(text) });
  await seedProposal(c, p.user ?? U, AGENT, {
    user_id: p.user ?? U,
    repo_key: p.repo ?? REPO_KEY,
    check_id: p.id,
    tier: x.tier,
    command: x.command,
    timeout_s: x.timeout,
    script_text: text,
    script_sha256: sha256(text),
    approval_hash: hash,
    ...p.extra,
  });
  return hash;
}

/** Runs one statement as Platform API's plan role under `user` and returns its `r`. */
async function api<T = Row>(c: pg.Client, sql: string, params: unknown[], user = U): Promise<T> {
  await asRole(c, API_ROLE, user);
  return (await c.query<{ r: T }>(sql, params)).rows[0]!.r;
}

const decide = (c: pg.Client, approve: string[], reject: string[] = []): Promise<Row> =>
  api(c, DECIDE_SQL, [REPO_KEY, approve, reject]);

/** Expects a user action to refuse with exactly `code`, then restores the transaction. */
async function refused(
  c: pg.Client,
  call: { sql: string; params: unknown[]; user?: string },
  code: string,
): Promise<void> {
  await c.query('SAVEPOINT user_refused');
  await expect(api(c, call.sql, call.params, call.user)).rejects.toMatchObject({
    code: PLAN_REFUSAL_STATE,
    message: code,
  });
  await c.query('ROLLBACK TO user_refused');
}

const refuseDecide = (c: pg.Client, approve: unknown, reject: unknown, code: string) =>
  refused(c, { sql: DECIDE_SQL, params: [REPO_KEY, approve, reject] }, code);

const readChecks = (c: pg.Client, user = U): Promise<Row[]> =>
  asOwner(c, user, 'SELECT * FROM runtime.repo_check ORDER BY repo_key, id');

describe.skipIf(!dbUrl)('repo check user actions (0196, integration)', () => {
  it('approves a proposal into a check and removes the pending proposals of its id', () =>
    planTx(async (c) => {
      const hash = await propose(c, { id: 'unit', extra: { paths: ['src/'] } });
      const older = await propose(c, { id: 'unit', text: 'older' });
      const kept = await propose(c, { id: 'unit', text: 'rejected' });
      await asOwner(
        c,
        U,
        "UPDATE runtime.repo_check_proposal SET state = 'rejected' WHERE approval_hash = $1",
        [kept],
      );
      expect(await decide(c, [hash])).toEqual({ approved: ['unit'], rejected: [] });
      const [row, ...rest] = await readChecks(c);
      expect(rest).toEqual([]);
      expect(row).toMatchObject({
        id: 'unit',
        tier: 'fast',
        command: 'pnpm unit',
        script_text: 'run unit',
        script_sha256: sha256('run unit'),
        approval_hash: hash,
        paths: ['src/'],
        timeout_s: 600,
        enabled: true,
      });
      expect(row!['approved_at']).toBeInstanceOf(Date);
      const left = await readProposals(c, U);
      expect(left.map((p) => [p['approval_hash'], p['state']])).toEqual([[kept, 'rejected']]);
      expect(left.some((p) => p['approval_hash'] === older)).toBe(false);
    }));

  it('approves a proposal whose command is exactly 1000 characters', () =>
    planTx(async (c) => {
      const command = 'x'.repeat(1000);
      const hash = await propose(c, { id: 'unit', command });
      expect(await decide(c, [hash])).toMatchObject({ approved: ['unit'] });
      expect((await readChecks(c))[0]).toMatchObject({ command });
    }));

  it('labels a check unbound when its script text is empty, in the proposal and once approved', () =>
    planTx(async (c) => {
      const bare = await propose(c, { id: 'bare', text: '' });
      const real = await propose(c, { id: 'real' });
      const proposals = await readProposals(c, U);
      const bound = (id: string) => proposals.find((p) => p['check_id'] === id)?.['script_bound'];
      expect([bound('bare'), bound('real')]).toEqual([false, true]);
      await decide(c, [bare, real]);
      const rows = await readChecks(c);
      expect(rows.map((r) => [r['id'], r['script_bound']])).toEqual([
        ['bare', false],
        ['real', true],
      ]);
      expect(await api(c, SET_SQL, [REPO_KEY, 'bare', false, null])).toMatchObject({
        script_bound: false,
      });
    }));

  it('replaces the script of a switched-off check and keeps enabled and paths', () =>
    planTx(async (c) => {
      const old = { approved_at: '2020-01-01T00:00:00Z', enabled: false, paths: ['lib/'] };
      await seedCheck(c, U, { ...old, command: 'pnpm unit' });
      const hash = await propose(c, { id: 'unit', text: 'new', extra: { paths: ['src/'] } });
      await decide(c, [hash]);
      const [row] = await readChecks(c);
      expect(row).toMatchObject({
        script_text: 'new',
        script_sha256: sha256('new'),
        approval_hash: hash,
        enabled: false,
        paths: ['lib/'],
      });
      expect((row!['approved_at'] as Date).getUTCFullYear()).toBeGreaterThan(2020);
    }));

  it('refuses a hash that is not a pending proposal of the repository, and changes nothing', () =>
    planTx(async (c) => {
      const pending = await propose(c, { id: 'unit' });
      const rejected = await propose(c, { id: 'lint' });
      await decide(c, [], [rejected]);
      const others = await propose(c, { id: 'other', user: OTHER_USER });
      const elsewhere = await propose(c, { id: 'away', repo: OTHER_REPO });
      const before = await readProposals(c, U);
      for (const hash of [sha256('unknown'), rejected, others, elsewhere]) {
        await refuseDecide(c, [pending, hash], [], 'check_unknown');
        await refuseDecide(c, [], [hash], 'check_unknown');
      }
      expect(await readProposals(c, U)).toEqual(before);
      expect(await readChecks(c)).toEqual([]);
      expect(await readChecks(c, OTHER_USER)).toEqual([]);
    }));

  it('remembers a rejected hash', () =>
    planTx(async (c) => {
      const hash = await propose(c, { id: 'unit' });
      expect(await decide(c, [], [hash])).toEqual({ approved: [], rejected: ['unit'] });
      const [row] = await readProposals(c, U);
      expect(row).toMatchObject({ approval_hash: hash, state: 'rejected' });
      expect(row!['decided_at']).toBeInstanceOf(Date);
      await refuseDecide(c, [hash], [], 'check_unknown');
      expect(await readChecks(c)).toEqual([]);
    }));

  it('refuses a second setup check and a sixteenth other check', () =>
    planTx(async (c) => {
      await seedCheck(c, U, { id: 'setup', tier: 'setup', timeout_s: 60 });
      await refuseDecide(c, [await propose(c, { id: 'boot', tier: 'setup' })], [], 'check_cap');
      expect(await decide(c, [await propose(c, { id: 'setup', tier: 'setup' })])).toMatchObject({
        approved: ['setup'],
      });
      for (let i = 0; i < MAX_OTHER; i += 1) {
        await seedCheck(c, U, { id: `c${i}`, timeout_s: 60 });
      }
      await refuseDecide(c, [await propose(c, { id: 'extra', timeout: 60 })], [], 'check_cap');
      const replace = await propose(c, { id: 'c0', timeout: 60 });
      expect(await decide(c, [replace])).toMatchObject({ approved: ['c0'] });
    }));

  it('caps the timeouts of the approved checks at 6000 s, counting a replaced check once', () =>
    planTx(async (c) => {
      const five = [];
      for (let i = 0; i < 5; i += 1) five.push(await propose(c, { id: `s${i}`, timeout: 1200 }));
      expect((await decide(c, five))['approved']).toEqual(['s0', 's1', 's2', 's3', 's4']);
      await asOwner(c, U, "UPDATE runtime.repo_check SET enabled = false WHERE id = 's0'");
      await refuseDecide(c, [await propose(c, { id: 's5', timeout: 1 })], [], 'check_cap');
      const same = await propose(c, { id: 's0', timeout: 1200, text: 'again' });
      const more = await propose(c, { id: 's1', timeout: 1201 });
      await refuseDecide(c, [more], [], 'check_cap');
      expect(await decide(c, [same])).toMatchObject({ approved: ['s0'] });
      const total = (await readChecks(c)).reduce((n, k) => n + (k['timeout_s'] as number), 0);
      expect(total).toBe(6000);
    }));

  it('refuses a proposal whose sha256 or approval hash does not cover its text', () =>
    planTx(async (c) => {
      const forged = sha256('other');
      const wrongSha = await checkHash(c, {
        tier: 'fast',
        command: 'pnpm a',
        sha: forged,
        timeout: 600,
      });
      await propose(c, { id: 'a', extra: { script_sha256: forged, approval_hash: wrongSha } });
      const wrongHash = sha256('not the hash');
      await propose(c, { id: 'b', extra: { approval_hash: wrongHash } });
      for (const hash of [wrongSha, wrongHash]) {
        await refuseDecide(c, [hash], [], 'check_invalid');
      }
      expect(await readChecks(c)).toEqual([]);
      expect(await readProposals(c, U)).toHaveLength(2);
    }));

  it('refuses overlapping, repeated, malformed, empty and more than 32 hashes', () =>
    planTx(async (c) => {
      const a = await propose(c, { id: 'a' });
      const b = await propose(c, { id: 'b' });
      const many = Array.from({ length: MAX_DECIDED + 1 }, (_, i) => sha256(`h${i}`));
      const bad: [unknown, unknown][] = [
        [[a], [a]],
        [[a, a], []],
        [[], [b, b]],
        [[], []],
        [null, null],
        [['A'.repeat(64)], []],
        [[a.slice(1)], []],
        [[a, null], []],
        [many, []],
        [many.slice(0, 16), many.slice(16)],
      ];
      for (const [approve, reject] of bad) {
        await refuseDecide(c, approve, reject, 'check_invalid');
      }
      await refused(c, { sql: DECIDE_SQL, params: ['', [a], []] }, 'check_invalid');
      expect(await decide(c, [b], [a])).toEqual({ approved: ['b'], rejected: ['a'] });
    }));

  it('switches a check off, sets its paths and removes it', () =>
    planTx(async (c) => {
      await seedCheck(c, U, { paths: ['src/'] });
      const off = await api(c, SET_SQL, [REPO_KEY, 'unit', false, null]);
      expect(off).toMatchObject({ id: 'unit', enabled: false, paths: ['src/'] });
      const paths = JSON.stringify(['a/', 'b/']);
      const set = await api(c, SET_SQL, [REPO_KEY, 'unit', null, paths]);
      expect(set).toMatchObject({ enabled: false, paths: ['a/', 'b/'] });
      const on = await api(c, SET_SQL, [REPO_KEY, 'unit', true, '[]']);
      expect(on).toMatchObject({ enabled: true, paths: [] });
      const invalid = [
        Array.from({ length: 33 }, (_, i) => `p${i}`),
        ['x'.repeat(301)],
        [1],
        { a: 'b' },
        'src/',
      ];
      for (const p of invalid) {
        const params = [REPO_KEY, 'unit', false, JSON.stringify(p)];
        await refused(c, { sql: SET_SQL, params }, 'check_invalid');
      }
      const ok = [REPO_KEY, 'unit', null, JSON.stringify(['x'.repeat(300)])];
      expect(await api(c, SET_SQL, ok)).toMatchObject({ paths: ['x'.repeat(300)] });
      await refused(c, { sql: SET_SQL, params: [REPO_KEY, 'nope', true, null] }, 'check_unknown');
      await refused(c, { sql: SET_SQL, params: [OTHER_REPO, 'unit', true, null] }, 'check_unknown');
      const other = { sql: SET_SQL, params: [REPO_KEY, 'unit', true, null], user: OTHER_USER };
      await refused(c, other, 'check_unknown');
      await api(c, REMOVE_SQL, [REPO_KEY, 'unit']);
      expect(await readChecks(c)).toEqual([]);
      await refused(c, { sql: REMOVE_SQL, params: [REPO_KEY, 'unit'] }, 'check_unknown');
    }));

  it('sets and reads back that a repository has no checks', () =>
    planTx(async (c) => {
      expect(await api(c, SETTING_SQL, [REPO_KEY, true])).toMatchObject({
        repo_key: REPO_KEY,
        no_checks: true,
      });
      expect(await api(c, SETTING_SQL, [REPO_KEY, false])).toMatchObject({ no_checks: false });
      expect(await readDevSetting(c, U, 'repo', REPO_KEY, 'no_checks')).toBe(false);
      for (const key of ['', 'k'.repeat(601), null]) {
        await refused(c, { sql: SETTING_SQL, params: [key, true] }, 'check_invalid');
      }
      await refused(c, { sql: SETTING_SQL, params: [REPO_KEY, null] }, 'check_invalid');
    }));

  it('answers plan_not_found without a user', () =>
    planTx(async (c) => {
      const hash = await propose(c, { id: 'unit' });
      const calls: [string, unknown[]][] = [
        [DECIDE_SQL, [REPO_KEY, [hash], []]],
        [SET_SQL, [REPO_KEY, 'unit', false, null]],
        [REMOVE_SQL, [REPO_KEY, 'unit']],
        [SETTING_SQL, [REPO_KEY, true]],
      ];
      for (const [sql, params] of calls) {
        await refused(c, { sql, params, user: NO_TENANT }, 'plan_not_found');
      }
      expect(await readProposals(c, U)).toMatchObject([{ state: 'pending' }]);
    }));

  it('keeps the agent worker and the runtime from the four functions and the helpers', () =>
    planTx(async (c) => {
      const hash = await propose(c, { id: 'unit' });
      const calls: [string, unknown[]][] = [
        [DECIDE_SQL, [REPO_KEY, [hash], []]],
        [SET_SQL, [REPO_KEY, 'unit', false, null]],
        [REMOVE_SQL, [REPO_KEY, 'unit']],
        [SETTING_SQL, [REPO_KEY, true]],
      ];
      for (const role of [PLAN_ROLE, RUNTIME_ROLE]) {
        await asRole(c, role, U);
        for (const [sql, params] of calls) {
          await expectDenied(c, sql, params, PG_INSUFFICIENT_PRIVILEGE);
        }
      }
      await asRole(c, API_ROLE, U);
      const helpers = [
        'SELECT runtime.repo_check_lock($1)',
        "SELECT runtime.repo_check_paths_ok('[]')",
        "SELECT runtime.repo_check_cap($1, $1, 'a', 'fast', 1)",
      ];
      for (const sql of helpers) {
        await expectDenied(c, sql, sql.includes('$1') ? [REPO_KEY] : [], PG_INSUFFICIENT_PRIVILEGE);
      }
    }));

  it('lets platform_api_plans read the six tables and write none of them', () =>
    planTx(async (c) => {
      await seedCheck(c, U);
      await asRole(c, API_ROLE, U);
      for (const table of TABLES) await c.query(`SELECT 1 FROM runtime.${table} LIMIT 1`);
      expect((await c.query('SELECT id FROM runtime.repo_check')).rows).toEqual([{ id: 'unit' }]);
      for (const table of TABLES) {
        const writes = [
          `INSERT INTO runtime.${table} DEFAULT VALUES`,
          `UPDATE runtime.${table} SET user_id = user_id`,
          `DELETE FROM runtime.${table}`,
        ];
        for (const sql of writes) await expectDenied(c, sql, [], PG_INSUFFICIENT_PRIVILEGE);
      }
    }));

  it('re-applies 0196 twice in one transaction', () =>
    oldDevSettingsTx(async (c) => {
      const sql = readFileSync(resolve(migrationsDir, MIGRATION_FILE), 'utf8');
      await reapplyMigrationSql(c, sql);
      await reapplyMigrationSql(c, sql);
      const hash = await propose(c, { id: 'unit' });
      expect(await decide(c, [hash])).toEqual({ approved: ['unit'], rejected: [] });
    }));
});
