import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import { dbUrl, fixture, randomUlid } from './__fixtures__/db.js';
import {
  asOwner,
  asRole,
  callPlan,
  createArgs,
  expectRefused,
  PLAN_ROLE,
  type PlanArgs,
  type PlanSummary,
  planTx,
  readPlan,
  seedSubAgent,
  seedTask,
} from './__fixtures__/plan.js';

/**
 * 0217: `plan update` stores the repository standards the lead hands over, and plan_context
 * answers the merged standards of the caller's plan, read without a plan_link write.
 */
const U = fixture('PSA');
const AGENT = fixture('PSG');
const REPO_KEY = 'git.example.org/team/app';
const LOCAL_KEY = `local:${AGENT}:~/work/app`;
const CONTEXT_SQL = 'SELECT runtime.plan_context($1, $2::jsonb) AS r';
const SETTING_SQL = `INSERT INTO runtime.dev_setting (user_id, scope, scope_id, key, value)
  VALUES ($1, $2, $3, 'standards', $4::jsonb)`;
const USER_DOC = { coding: { max_file_lines: 400 }, testing: { min_coverage_percent: 80 } };
const STRICT_DOC = { coding: { max_file_lines: 300 } };
const PENDING_DOC = { testing: { min_coverage_percent: 70 }, coding: { notes: 'Repo note.' } };

type Valued = { value: unknown; source: string };
type Standards = {
  groups: Record<string, Record<string, Valued>>;
  notes: Record<string, { text: string; source: string }[]>;
  rules: Record<string, number>;
  repo: { sha256: string; state: string; loosens: number } | null;
};
type Context = { settings: Record<string, unknown>; tainted: boolean; standards?: Standards };
type Put = { sha256: string; state: string; loosens: number } | null;

interface Lead {
  task: string;
  id: string;
}

/** Creates a plan of AGENT from a fresh lead task. */
async function start(c: pg.Client, extra: PlanArgs = {}): Promise<Lead> {
  const task = await seedTask(c, U, AGENT);
  const res = await callPlan(c, U, 'create', task, createArgs(extra));
  return { task, id: res.plan.id };
}

/** `plan update` of `lead` with `repo_standards` and the other fields of `extra`. */
function putRepo(c: pg.Client, lead: Lead, doc: unknown, extra: PlanArgs = {}) {
  const args = { plan: lead.id, repo_standards: doc, ...extra };
  return callPlan<{ plan: PlanSummary; standards: Put }>(c, U, 'update', lead.task, args);
}

/** Writes the standards doc of U at the user scope ('') or of an agent. */
async function setStandards(c: pg.Client, doc: unknown, agent = ''): Promise<void> {
  const scope = agent === '' ? 'user' : 'agent';
  await asOwner(c, U, SETTING_SQL, [U, scope, agent, JSON.stringify(doc)]);
}

/** Calls runtime.plan_context as the agent worker under U. */
async function context(c: pg.Client, task: string, args: PlanArgs = {}): Promise<Context> {
  await asRole(c, PLAN_ROLE, U);
  return (await c.query<{ r: Context }>(CONTEXT_SQL, [task, JSON.stringify(args)])).rows[0]!.r;
}

/** The repo_standard rows of U, as the owner. */
function repoRows(c: pg.Client): Promise<Record<string, unknown>[]> {
  return asOwner(c, U, 'SELECT * FROM runtime.repo_standard WHERE user_id = $1', [U]);
}

/** How many plan_link rows U has, as the owner. */
async function linkCount(c: pg.Client): Promise<number> {
  const sql = 'SELECT count(*)::int AS n FROM runtime.plan_link WHERE user_id = $1';
  return (await asOwner<{ n: number }>(c, U, sql, [U]))[0]!.n;
}

describe.skipIf(!dbUrl)('plan update: repo_standards (0217, integration)', () => {
  it("stores a valid doc for the plan's repository and answers its sha256 and state", () =>
    planTx(async (c) => {
      await setStandards(c, USER_DOC);
      const lead = await start(c);
      const before = await readPlan(c, U, lead.id);
      const res = await putRepo(c, lead, STRICT_DOC);
      expect(res.standards).toEqual({
        sha256: expect.stringMatching(/^[0-9a-f]{64}$/),
        state: 'applied',
        loosens: 0,
      });
      const rows = await repoRows(c);
      expect(rows).toEqual([
        expect.objectContaining({ repo_key: REPO_KEY, doc: STRICT_DOC, agent_id: AGENT }),
      ]);
      expect(rows[0]!['doc_sha256']).toBe(res.standards!.sha256);
      const after = await readPlan(c, U, lead.id);
      expect(after['approved_at']).toEqual(before['approved_at']);
      expect(after['status']).toBe(before['status']);
      const pending = await putRepo(c, lead, PENDING_DOC);
      expect(pending.standards).toMatchObject({ state: 'pending', loosens: 2 });
    }));

  it('refuses a doc that does not fit with plan_invalid and applies nothing of the update', () =>
    planTx(async (c) => {
      const lead = await start(c);
      for (const doc of [{ coding: { max_file_lines: 1 } }, { styling: { x: 1 } }, null, []]) {
        const args = { plan: lead.id, goal: 'Another goal.', repo_standards: doc };
        await expectRefused(c, U, { fn: 'update', taskId: lead.task, args }, 'plan_invalid');
      }
      expect((await readPlan(c, U, lead.id))['goal']).toBe(createArgs()['goal']);
      expect(await repoRows(c)).toEqual([]);
    }));

  it('a sub-agent cannot send repo standards', () =>
    planTx(async (c) => {
      const lead = await start(c);
      const child = await seedSubAgent(c, U, AGENT, { planId: lead.id, planTaskId: 't1' });
      const args = { plan: lead.id, repo_standards: STRICT_DOC };
      await expectRefused(c, U, { fn: 'update', taskId: child, args }, 'plan_lead_only');
      expect(await repoRows(c)).toEqual([]);
    }));

  it('an empty object deletes the row', () =>
    planTx(async (c) => {
      const lead = await start(c);
      await putRepo(c, lead, STRICT_DOC);
      expect((await putRepo(c, lead, {})).standards).toBeNull();
      expect(await repoRows(c)).toEqual([]);
      await putRepo(c, lead, STRICT_DOC);
      expect((await putRepo(c, lead, { coding: {} })).standards).toBeNull();
      expect(await repoRows(c)).toEqual([]);
    }));

  it('a plan under a local key still stores the doc, under that key', () =>
    planTx(async (c) => {
      const lead = await start(c, { repo: '~/work/app', repo_key: LOCAL_KEY, repo_label: 'app' });
      await putRepo(c, lead, STRICT_DOC);
      expect((await repoRows(c)).map((row) => row['repo_key'])).toEqual([LOCAL_KEY]);
    }));

  it('an update without repo_standards answers only the plan', () =>
    planTx(async (c) => {
      const lead = await start(c);
      const res = await callPlan(c, U, 'update', lead.task, { plan: lead.id, goal: 'New goal.' });
      expect(Object.keys(res)).toEqual(['plan']);
      expect(await repoRows(c)).toEqual([]);
    }));
});

describe.skipIf(!dbUrl)('plan_context: standards (0217, integration)', () => {
  it('has no standards key when there are no standards anywhere', () =>
    planTx(async (c) => {
      const lead = await start(c);
      const res = await context(c, lead.task, { plan: lead.id });
      expect('standards' in res).toBe(false);
      expect(res.tainted).toBe(false);
    }));

  it("answers the user's standards alone, not tainted", () =>
    planTx(async (c) => {
      await setStandards(c, USER_DOC);
      const lead = await start(c);
      for (const args of [{ plan: lead.id }, {}, { plan: randomUlid() }]) {
        const res = await context(c, lead.task, args);
        expect(res.tainted).toBe(false);
        expect(res.standards!.groups).toEqual({
          coding: { max_file_lines: { value: 400, source: 'user' } },
          testing: { min_coverage_percent: { value: 80, source: 'user' } },
        });
        expect(res.standards!.rules).toEqual({ maxFileLines: 400 });
      }
    }));

  it("an applied repo value has source 'repo' and taints the context", () =>
    planTx(async (c) => {
      await setStandards(c, USER_DOC);
      const lead = await start(c);
      await putRepo(c, lead, STRICT_DOC);
      const res = await context(c, lead.task, { plan: lead.id });
      expect(res.tainted).toBe(true);
      expect(res.standards!.groups['coding']).toEqual({
        max_file_lines: { value: 300, source: 'repo' },
      });
      expect(res.standards!.rules).toEqual({ maxFileLines: 300 });
      expect(res.standards!.repo).toMatchObject({ state: 'applied', loosens: 0 });
      // Naming no plan, the lead's context has no repository.
      expect((await context(c, lead.task)).tainted).toBe(false);
    }));

  it("while a decision is pending it holds the user's values only, and state 'pending'", () =>
    planTx(async (c) => {
      await setStandards(c, USER_DOC);
      const lead = await start(c);
      await putRepo(c, lead, PENDING_DOC);
      const res = await context(c, lead.task, { plan: lead.id });
      expect(res.tainted).toBe(false);
      expect(res.standards!.groups).toEqual({
        coding: { max_file_lines: { value: 400, source: 'user' } },
        testing: { min_coverage_percent: { value: 80, source: 'user' } },
      });
      expect(res.standards!.notes).toEqual({});
      expect(res.standards!.repo).toMatchObject({ state: 'pending', loosens: 2 });
      expect(JSON.stringify(res)).not.toContain('Repo note.');
    }));

  it("an implementer and a reviewer read the lead's merged set, every value with its source", () =>
    planTx(async (c) => {
      await setStandards(c, { ...USER_DOC, coding: { max_file_lines: 400, notes: 'Mine.' } });
      await setStandards(c, { testing: { min_coverage_percent: 90 } }, AGENT);
      const lead = await start(c);
      await putRepo(c, lead, { ...STRICT_DOC, security: { no_secrets_in_code: true } });
      const implementer = await seedSubAgent(c, U, AGENT, { planId: lead.id, planTaskId: 't1' });
      const reviewer = await seedSubAgent(c, U, AGENT, { planId: lead.id, reviewId: randomUlid() });
      const expected = await context(c, lead.task, { plan: lead.id });
      expect(expected.standards!.groups).toEqual({
        coding: { max_file_lines: { value: 300, source: 'repo' } },
        security: { no_secrets_in_code: { value: true, source: 'repo' } },
        testing: { min_coverage_percent: { value: 90, source: 'agent' } },
      });
      expect(expected.standards!.notes).toEqual({ coding: [{ text: 'Mine.', source: 'user' }] });
      for (const task of [implementer, reviewer]) {
        const res = await context(c, task);
        expect(res.standards).toEqual(expected.standards);
        expect(res.tainted).toBe(true);
      }
    }));

  it("a sub-agent that names another plan still gets its own plan's standards", () =>
    planTx(async (c) => {
      const lead = await start(c);
      await putRepo(c, lead, STRICT_DOC);
      const other = await start(c, { repo_key: 'git.example.org/team/other', repo_label: 'o' });
      await putRepo(c, other, { coding: { max_file_lines: 100 } });
      const child = await seedSubAgent(c, U, AGENT, { planId: lead.id, planTaskId: 't1' });
      const res = await context(c, child, { plan: other.id });
      expect(res.standards!.groups['coding']!['max_file_lines']!.value).toBe(300);
    }));

  it('writes no plan_link row', () =>
    planTx(async (c) => {
      await setStandards(c, USER_DOC);
      const lead = await start(c);
      const child = await seedSubAgent(c, U, AGENT, { planId: lead.id, planTaskId: 't1' });
      const before = await linkCount(c);
      expect((await context(c, lead.task, { plan: lead.id })).standards).toBeDefined();
      expect((await context(c, child, { plan: lead.id })).standards).toBeDefined();
      expect(await linkCount(c)).toBe(before);
    }));
});
