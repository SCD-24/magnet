import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MIGRATION_LOCK_KEY } from './migrate.js';
import {
  PG_INSUFFICIENT_PRIVILEGE,
  dbUrl,
  expectDenied,
  fixture,
  inTx,
  lockMigrationDdl,
  randomUlid,
} from './__fixtures__/db.js';
import {
  asOwner,
  asRole,
  callPlan,
  createArgs,
  PLAN_REFUSAL_STATE,
  PLAN_ROLE,
  type PlanSummary,
  planTx,
  seedTask,
} from './__fixtures__/plan.js';

/**
 * 0217: runtime.repo_standard_decide, the user's approval or rejection of the repository
 * standards of a plan's repository at the sha256 they saw, and runtime.plan_standards_view.
 */
const U = fixture('RDA');
const OTHER = fixture('RDV');
const AGENT = fixture('RDG');
/** Tenant of the committed rows of the lock test; removed after the run. */
const CU = randomUlid();
const API_ROLE = 'platform_api_plans';
const DECIDE_SQL = 'SELECT runtime.repo_standard_decide($1, $2, $3) AS r';
const VIEW_SQL = 'SELECT runtime.plan_standards_view($1) AS r';
const SETTING_SQL = `INSERT INTO runtime.dev_setting (user_id, scope, scope_id, key, value)
  VALUES ($1, 'user', '', 'standards', $2::jsonb)`;
const USER_DOC = { coding: { max_file_lines: 400 }, testing: { min_coverage_percent: 80 } };
const PENDING_DOC = { testing: { min_coverage_percent: 70 }, coding: { notes: 'Repo note.' } };

type Valued = { value: unknown; source: string };
type Merged = {
  groups: Record<string, Record<string, Valued>>;
  notes: Record<string, { text: string; source: string }[]>;
  repo: { sha256: string; state: string; loosens: unknown[] } | null;
};
type Decision = { sha256: string; state: string; loosens: number };
type Row = Record<string, unknown>;

interface Lead {
  task: string;
  id: string;
}

/** Creates a plan of `user` and AGENT from a fresh lead task. */
async function start(c: pg.Client, user = U): Promise<Lead> {
  const task = await seedTask(c, user, AGENT);
  const res = await callPlan<{ plan: PlanSummary }>(c, user, 'create', task, createArgs());
  return { task, id: res.plan.id };
}

/** `plan update` of `lead` with `doc` as repo_standards; the stored sha256. */
async function putRepo(c: pg.Client, lead: Lead, doc: unknown, user = U): Promise<string> {
  const args = { plan: lead.id, repo_standards: doc };
  const res = await callPlan<{ standards: Decision }>(c, user, 'update', lead.task, args);
  return res.standards.sha256;
}

/** Replaces the user-scope standards doc of U. */
async function setStandards(c: pg.Client, doc: unknown): Promise<void> {
  const del = "DELETE FROM runtime.dev_setting WHERE user_id = $1 AND key = 'standards'";
  await asOwner(c, U, del, [U]);
  await asOwner(c, U, SETTING_SQL, [U, JSON.stringify(doc)]);
}

/** Calls runtime.repo_standard_decide as the platform API under `user`. */
async function decide(c: pg.Client, plan: string, sha: string, approve: boolean, user = U) {
  await asRole(c, API_ROLE, user);
  return (await c.query<{ r: Decision }>(DECIDE_SQL, [plan, sha, approve])).rows[0]!.r;
}

/** Expects runtime.repo_standard_decide to refuse with exactly `code`. */
async function decideRefused(
  c: pg.Client,
  call: [string, string, boolean],
  code: string,
  user = U,
) {
  await c.query('SAVEPOINT decide_refused');
  await expect(decide(c, ...call, user)).rejects.toMatchObject({
    code: PLAN_REFUSAL_STATE,
    message: code,
  });
  await c.query('ROLLBACK TO decide_refused');
}

/** Calls runtime.plan_standards_view as the platform API under `user`. */
async function view(c: pg.Client, plan: string, user = U): Promise<Merged | null> {
  await asRole(c, API_ROLE, user);
  return (await c.query<{ r: Merged | null }>(VIEW_SQL, [plan])).rows[0]!.r;
}

/** The repo_standard row of `user`, as the owner. */
async function repoRow(c: pg.Client, user = U): Promise<Row> {
  const sql = 'SELECT * FROM runtime.repo_standard WHERE user_id = $1';
  return (await asOwner(c, user, sql, [user]))[0]!;
}

describe.skipIf(!dbUrl)('repo_standard_decide (0217, integration)', () => {
  it("approve applies the pending values and the repo note with source 'repo'", () =>
    planTx(async (c) => {
      await setStandards(c, USER_DOC);
      const lead = await start(c);
      const sha = await putRepo(c, lead, PENDING_DOC);
      expect(await decide(c, lead.id, sha, true)).toEqual({
        sha256: sha,
        state: 'applied',
        loosens: 2,
      });
      expect(await repoRow(c)).toMatchObject({
        approved_sha256: sha,
        approved_loosens: [
          { group: 'coding', key: 'notes', repo_value: 'Repo note.' },
          { group: 'testing', key: 'min_coverage_percent', repo_value: 70 },
        ],
      });
      const merged = (await view(c, lead.id))!;
      expect(merged.groups['testing']).toEqual({
        min_coverage_percent: { value: 70, source: 'repo' },
      });
      expect(merged.notes).toEqual({ coding: [{ text: 'Repo note.', source: 'repo' }] });
      await asRole(c, PLAN_ROLE, U);
      const ctx = await c.query('SELECT runtime.plan_context($1, $2::jsonb) AS r', [
        lead.task,
        JSON.stringify({ plan: lead.id }),
      ]);
      expect(ctx.rows[0].r).toMatchObject({ tainted: true, standards: { notes: merged.notes } });
    }));

  it('stops holding once one more repo value becomes pending, the approved ones included', () =>
    planTx(async (c) => {
      await setStandards(c, USER_DOC);
      const lead = await start(c);
      const doc = { coding: { max_file_lines: 300 }, testing: { min_coverage_percent: 70 } };
      const sha = await putRepo(c, lead, doc);
      expect((await decide(c, lead.id, sha, true)).state).toBe('applied');
      // The user tightens max_file_lines: the repo's 300 is now a loosening nobody approved.
      await setStandards(c, {
        coding: { max_file_lines: 200 },
        testing: { min_coverage_percent: 80 },
      });
      const merged = (await view(c, lead.id))!;
      expect(merged.repo!.state).toBe('pending');
      expect(merged.groups).toEqual({
        coding: { max_file_lines: { value: 200, source: 'user' } },
        testing: { min_coverage_percent: { value: 80, source: 'user' } },
      });
    }));

  it('keeps holding when the user changes their value of an approved key', () =>
    planTx(async (c) => {
      await setStandards(c, USER_DOC);
      const lead = await start(c);
      const sha = await putRepo(c, lead, PENDING_DOC);
      await decide(c, lead.id, sha, true);
      await setStandards(c, { testing: { min_coverage_percent: 90 } });
      const merged = (await view(c, lead.id))!;
      expect(merged.repo!.state).toBe('applied');
      expect(merged.groups['testing']!['min_coverage_percent']).toEqual({
        value: 70,
        source: 'repo',
      });
    }));

  it('a changed doc from plan update is pending again, under another sha256', () =>
    planTx(async (c) => {
      await setStandards(c, USER_DOC);
      const lead = await start(c);
      const sha = await putRepo(c, lead, PENDING_DOC);
      await decide(c, lead.id, sha, true);
      const next = await putRepo(c, lead, { testing: { min_coverage_percent: 60 } });
      expect(next).not.toBe(sha);
      const merged = (await view(c, lead.id))!;
      expect(merged.repo).toMatchObject({ sha256: next, state: 'pending' });
      expect(merged.groups['testing']!['min_coverage_percent']!.source).toBe('user');
    }));

  it('refuses a decision of a doc that was replaced with standards_changed', () =>
    planTx(async (c) => {
      const lead = await start(c);
      const first = await putRepo(c, lead, PENDING_DOC);
      await putRepo(c, lead, { testing: { min_coverage_percent: 60 } });
      await decideRefused(c, [lead.id, first, true], 'standards_changed');
      await decideRefused(c, [lead.id, first, false], 'standards_changed');
      expect(await repoRow(c)).toMatchObject({ approved_sha256: null, rejected: [] });
    }));

  it('remembers a rejection, at most 20, and a later approve of the same sha256 clears it', () =>
    planTx(async (c) => {
      await setStandards(c, USER_DOC);
      const lead = await start(c);
      const sha = await putRepo(c, lead, PENDING_DOC);
      await decide(c, lead.id, sha, true);
      expect(await decide(c, lead.id, sha, false)).toEqual({
        sha256: sha,
        state: 'rejected',
        loosens: 2,
      });
      expect(await repoRow(c)).toMatchObject({
        approved_sha256: null,
        approved_loosens: [],
        rejected: [sha],
      });
      expect((await view(c, lead.id))!.groups['testing']!['min_coverage_percent']!.source).toBe(
        'user',
      );
      expect((await decide(c, lead.id, sha, true)).state).toBe('applied');
      expect((await repoRow(c))['rejected']).toEqual([]);
      const old = Array.from({ length: 20 }, (_, i) => i.toString(16).padStart(64, '0'));
      const sql = 'UPDATE runtime.repo_standard SET rejected = $2::jsonb WHERE user_id = $1';
      await asOwner(c, U, sql, [U, JSON.stringify(old)]);
      await decide(c, lead.id, sha, false);
      expect((await repoRow(c))['rejected']).toEqual([...old.slice(1), sha]);
    }));

  it("refuses another user's plan, an unknown plan and no user with plan_not_found", () =>
    planTx(async (c) => {
      const lead = await start(c, OTHER);
      const sha = await putRepo(c, lead, PENDING_DOC, OTHER);
      await decideRefused(c, [lead.id, sha, true], 'plan_not_found');
      await decideRefused(c, [randomUlid(), sha, true], 'plan_not_found');
      await decideRefused(c, [lead.id, sha, true], 'plan_not_found', '');
      expect(await repoRow(c, OTHER)).toMatchObject({ approved_sha256: null });
    }));

  it('refuses a plan whose repository has no doc with standards_none', () =>
    planTx(async (c) => {
      const lead = await start(c);
      await decideRefused(c, [lead.id, 'a'.repeat(64), true], 'standards_none');
    }));

  it('agent_worker_plan and runtime_service cannot decide or view', () =>
    planTx(async (c) => {
      const lead = await start(c);
      const sha = await putRepo(c, lead, PENDING_DOC);
      for (const role of [PLAN_ROLE, 'runtime_service']) {
        await asRole(c, role, U);
        await expectDenied(c, DECIDE_SQL, [lead.id, sha, true], PG_INSUFFICIENT_PRIVILEGE);
        await expectDenied(c, VIEW_SQL, [lead.id], PG_INSUFFICIENT_PRIVILEGE);
      }
    }));

  it("plan_standards_view answers NULL for another user's plan", () =>
    planTx(async (c) => {
      const lead = await start(c, OTHER);
      await putRepo(c, lead, PENDING_DOC, OTHER);
      expect(await view(c, lead.id)).toBeNull();
      expect(await view(c, lead.id, '')).toBeNull();
      expect((await view(c, lead.id, OTHER))!.repo!.state).toBe('pending');
    }));
});

/** Runs `fn` in a transaction of `c` that is committed. */
async function committed<T>(c: pg.Client, fn: () => Promise<T>): Promise<T> {
  await c.query('BEGIN');
  try {
    const out = await fn();
    await c.query('COMMIT');
    return out;
  } catch (error) {
    await c.query('ROLLBACK');
    throw error;
  }
}

describe.skipIf(!dbUrl)('repo_standard_decide and plan update in turn (0217, integration)', () => {
  beforeAll(async () => {
    // Applies the migrations once, as every other DB-gated file does.
    await inTx(() => Promise.resolve());
  });

  afterAll(async () => {
    const c = new pg.Client({ connectionString: dbUrl });
    await c.connect();
    try {
      await committed(c, async () => {
        await lockMigrationDdl(c);
        for (const table of ['repo_standard', 'plan', 'task']) {
          await asOwner(c, CU, `DELETE FROM runtime.${table} WHERE user_id = $1`, [CU]);
        }
      });
    } finally {
      await c.end();
    }
  });

  it('a plan update with a new doc waits for an open approve and is not approved after it', async () => {
    const a = new pg.Client({ connectionString: dbUrl });
    const b = new pg.Client({ connectionString: dbUrl });
    await Promise.all([a.connect(), b.connect()]);
    try {
      // `a` alone holds the migration lock for its session, before either touches a table.
      await a.query('SELECT pg_advisory_lock($1)', [MIGRATION_LOCK_KEY]);
      const { lead, first } = await committed(a, async () => {
        const lead = await start(a, CU);
        return { lead, first: await putRepo(a, lead, PENDING_DOC, CU) };
      });

      await a.query('BEGIN');
      await decide(a, lead.id, first, true, CU);
      // The open approve holds the repo_standard row lock.
      await b.query('BEGIN');
      await b.query('SAVEPOINT probe');
      await asRole(b, 'runtime_owner', CU);
      const probe = 'SELECT 1 FROM runtime.repo_standard WHERE user_id = $1 FOR UPDATE NOWAIT';
      await expect(b.query(probe, [CU])).rejects.toMatchObject({ code: '55P03' });
      await b.query('ROLLBACK TO probe');

      await asRole(b, PLAN_ROLE, CU);
      // CU has no standards of its own: a note is what stays pending.
      const args = { plan: lead.id, repo_standards: { coding: { notes: 'Another note.' } } };
      const sql = 'SELECT runtime.plan_update($1, $2::jsonb, false) AS r';
      const update = Promise.allSettled([b.query(sql, [lead.task, JSON.stringify(args)])]);
      await a.query('COMMIT');
      const [res] = await update;
      expect(res.status).toBe('fulfilled');
      await b.query('COMMIT');

      const row = await committed(a, () => repoRow(a, CU));
      expect(row['approved_sha256']).toBe(first);
      expect(row['doc_sha256']).not.toBe(first);
      const merged = await committed(a, () => view(a, lead.id, CU));
      expect(merged!.repo!.state).toBe('pending');
    } finally {
      await Promise.all([a.query('ROLLBACK'), b.query('ROLLBACK')]);
      await Promise.all([a.end(), b.end()]);
    }
  });
});
