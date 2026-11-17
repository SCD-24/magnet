import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import { migrationsDir } from './migrate.js';
import { dbUrl, fixture, randomUlid, reapplyMigrationSql } from './__fixtures__/db.js';
import {
  asOwner,
  callPlan,
  createArgs,
  expectRefused,
  type PlanArgs,
  planTx,
  readPlan,
  readPlanTasks,
  seedSubAgent,
  seedTask,
  setTaskStatus,
  taskItem,
} from './__fixtures__/plan.js';
import { BASE_SHA, COMMIT_SHA } from './__fixtures__/plan-review.js';

const FUNCTIONS_FILE = '0183_plan_finding_functions.sql';
const U = fixture('FA');
const AGENT = fixture('FB');
const MAX_TASKS = 40;
const MAX_REASON = 4000;
const REASON = 'Covered by the parser test.';
const REVIEW_SQL = `INSERT INTO runtime.plan_review (id, plan_id, user_id, commit_sha, base_sha)
  VALUES ($1, $2, $3, $4, $5)`;
const FINDING_SQL = `INSERT INTO runtime.plan_finding (id, plan_id, user_id, review_id, severity,
    text, tainted)
  SELECT x.id, $1, $2, $3, x.severity, 'A finding.', $6
  FROM unnest($4::text[], $5::text[]) AS x(id, severity)`;

type Row = Record<string, unknown>;
type SetResult = { plan: { id: string; tasks: { id: string }[] }; findings: Row[] };

interface Plan {
  lead: string;
  id: string;
}

/** Creates a plan of AGENT from a fresh lead task. */
async function start(c: pg.Client, extra: PlanArgs = {}): Promise<Plan> {
  const lead = await seedTask(c, U, AGENT);
  const { plan } = await callPlan(c, U, 'create', lead, createArgs(extra));
  return { lead, id: plan.id };
}

/** Seeds one review of `plan` holding a finding of each severity, as the table owner. */
async function seedFindings(
  c: pg.Client,
  plan: Plan,
  severities: string[],
  tainted = false,
): Promise<string[]> {
  const review = randomUlid();
  await asOwner(c, U, REVIEW_SQL, [review, plan.id, U, COMMIT_SHA, BASE_SHA]);
  const ids = severities.map(() => randomUlid());
  await asOwner(c, U, FINDING_SQL, [plan.id, U, review, ids, severities, tainted]);
  return ids;
}

/** Reads findings by id as the table owner. */
function readRows(c: pg.Client, ids: string[]): Promise<Row[]> {
  const sql = 'SELECT * FROM runtime.plan_finding WHERE id = ANY ($1) ORDER BY id';
  return asOwner(c, U, sql, [ids]);
}

/** Calls plan_finding_set on `plan` from `task`. */
function setFindings(c: pg.Client, task: string, plan: Plan, args: PlanArgs): Promise<SetResult> {
  return callPlan<SetResult>(c, U, 'finding_set', task, { plan: plan.id, ...args });
}

/** Expects plan_finding_set on `plan` from `task` to refuse with `code`. */
function refused(
  c: pg.Client,
  task: string,
  plan: Plan,
  args: PlanArgs,
  code: string,
): Promise<void> {
  const call = { fn: 'finding_set' as const, taskId: task, args: { plan: plan.id, ...args } };
  return expectRefused(c, U, call, code);
}

describe.skipIf(!dbUrl)('plan functions: finding (0183, integration)', () => {
  it('resolves with a reason and asks for an acknowledgement of a blocking finding', async () => {
    await planTx(async (c) => {
      const plan = await start(c);
      const ids = await seedFindings(c, plan, ['blocking', 'minor']);
      for (const reason of [undefined, '', 'x'.repeat(MAX_REASON + 1), 3]) {
        await refused(c, plan.lead, plan, { op: 'resolve', ids, reason }, 'plan_invalid');
      }
      await refused(c, plan.lead, plan, { op: 'close', ids, reason: REASON }, 'plan_invalid');
      const res = await setFindings(c, plan.lead, plan, { op: 'resolve', ids, reason: REASON });
      expect(res.plan).toMatchObject({ id: plan.id });
      const sorted = [...ids].sort();
      expect(res.findings).toEqual(sorted.map((id) => ({ id, status: 'resolved' })));
      const [blocking, minor] = ids.map((id) => ({
        id,
        status: 'resolved',
        resolution_reason: REASON,
      }));
      const rows = await readRows(c, ids);
      expect(rows.find((r) => r['id'] === ids[0])).toMatchObject({
        ...blocking,
        ack_required: true,
      });
      expect(rows.find((r) => r['id'] === ids[1])).toMatchObject({ ...minor, ack_required: false });
      expect(rows.every((r) => r['acked_at'] === null && r['fix_task_id'] === null)).toBe(true);
    });
  });

  it('keeps a resolved blocking finding from shipping until the user acknowledges it', async () => {
    await planTx(async (c) => {
      const plan = await start(c);
      for (const t of ['t1', 't2']) await setTaskStatus(c, U, plan.id, t, 'done');
      const ids = await seedFindings(c, plan, ['blocking']);
      await setFindings(c, plan.lead, plan, { op: 'resolve', ids, reason: REASON });
      const ship = { fn: 'ship' as const, taskId: plan.lead, args: { plan: plan.id } };
      await expectRefused(c, U, ship, 'plan_finding_open');
      await asOwner(c, U, 'UPDATE runtime.plan_finding SET acked_at = now() WHERE id = $1', ids);
      const res = await callPlan<Row>(c, U, 'ship', plan.lead, { plan: plan.id });
      expect(res).toMatchObject({ mode: 'push-only', plan: { status: 'ready_to_ship' } });
    });
  });

  it('turns findings into a fix task and asks for the approval again', async () => {
    await planTx(async (c) => {
      const plan = await start(c, { risk: { deletes_data: true } });
      await asOwner(c, U, 'UPDATE runtime.plan SET approved_at = now() WHERE id = $1', [plan.id]);
      const ids = await seedFindings(c, plan, ['blocking', 'major']);
      for (const task of [undefined, 'fix', [taskItem('t3')], null]) {
        await refused(c, plan.lead, plan, { op: 'fix_task', ids, task }, 'plan_invalid');
      }
      await refused(
        c,
        plan.lead,
        plan,
        { op: 'fix_task', ids, task: { id: 't3' } },
        'plan_invalid',
      );
      const args = { op: 'fix_task', ids, task: taskItem('t3', { wave: 2 }) };
      const res = await setFindings(c, plan.lead, plan, args);
      expect(res.plan.tasks.map((t) => t.id)).toEqual(['t1', 't2', 't3']);
      expect(res.findings).toEqual([...ids].sort().map((id) => ({ id, status: 'fix_task' })));
      const rows = await readRows(c, ids);
      const linked = { status: 'fix_task', fix_task_id: 't3', ack_required: false, tainted: false };
      expect(rows).toEqual([expect.objectContaining(linked), expect.objectContaining(linked)]);
      expect(await readPlan(c, U, plan.id)).toMatchObject({ approved_at: null, tainted: false });
      const tasks = await readPlanTasks(c, U, plan.id);
      expect(tasks[2]).toMatchObject({ id: 't3', wave: 2, status: 'open', tainted: false });
    });
  });

  it('changes nothing when a named finding is not open or not of the plan', async () => {
    await planTx(async (c) => {
      const plan = await start(c);
      const other = await start(c, { repo_key: 'git.example.org/team/other' });
      const [done, open] = await seedFindings(c, plan, ['minor', 'major']);
      const [foreign] = await seedFindings(c, other, ['minor']);
      await setFindings(c, plan.lead, plan, { op: 'resolve', ids: [done], reason: REASON });
      const again = { op: 'resolve', ids: [open, done], reason: REASON };
      await refused(c, plan.lead, plan, again, 'plan_finding_state');
      const fix = { op: 'fix_task', ids: [done], task: taskItem('t3') };
      await refused(c, plan.lead, plan, fix, 'plan_finding_state');
      expect(await readRows(c, [open!])).toEqual([expect.objectContaining({ status: 'open' })]);
      expect(await readPlanTasks(c, U, plan.id)).toHaveLength(2);
      const bad = [[open, foreign], [open, randomUlid()], [open, open], [], ['nope'], [1], 'x'];
      for (const ids of bad) {
        await refused(c, plan.lead, plan, { op: 'resolve', ids, reason: REASON }, 'plan_invalid');
      }
      const tooMany = Array.from({ length: MAX_TASKS + 1 }, () => randomUlid());
      await refused(
        c,
        plan.lead,
        plan,
        { op: 'resolve', ids: tooMany, reason: REASON },
        'plan_invalid',
      );
      const stillOpen = expect.objectContaining({ status: 'open' }) as unknown;
      expect(await readRows(c, [open!, foreign!])).toEqual([stillOpen, stillOpen]);
    });
  });

  it('refuses a sub-agent, a reviewer, a paused plan and a 41st task', async () => {
    await planTx(async (c) => {
      const plan = await start(c);
      const ids = await seedFindings(c, plan, ['minor']);
      const args = { op: 'resolve', ids, reason: REASON };
      const sub = await seedSubAgent(c, U, AGENT, { planId: plan.id, planTaskId: 't1' });
      const reviewer = await seedSubAgent(c, U, AGENT, {
        planId: plan.id,
        reviewId: fixture('FR'),
      });
      for (const task of [sub, reviewer]) await refused(c, task, plan, args, 'plan_lead_only');
      await callPlan(c, U, 'state', plan.lead, { plan: plan.id, to: 'pause' });
      await refused(c, plan.lead, plan, args, 'plan_not_open');

      const tasks = Array.from({ length: MAX_TASKS }, (_, i) => taskItem(`t${i}`));
      const full = await start(c, { repo_key: 'git.example.org/team/full', tasks });
      const fullIds = await seedFindings(c, full, ['major']);
      const fix = { op: 'fix_task', ids: fullIds, task: taskItem('extra') };
      await refused(c, full.lead, full, fix, 'plan_cap');
      expect(await readRows(c, fullIds)).toEqual([expect.objectContaining({ status: 'open' })]);
    });
  });

  it('marks the rows it writes with the taint of the call and of the findings', async () => {
    await planTx(async (c) => {
      const plan = await start(c);
      const [web, clean] = await seedFindings(c, plan, ['minor', 'minor']);
      const webTask = await seedTask(c, U, AGENT, ['web']);
      await setFindings(c, webTask, plan, { op: 'resolve', ids: [web], reason: REASON });
      const rows = await readRows(c, [web!, clean!]);
      expect(rows.find((r) => r['id'] === web)).toMatchObject({ tainted: true });
      expect(rows.find((r) => r['id'] === clean)).toMatchObject({ tainted: false, status: 'open' });

      const tainted = await seedFindings(c, plan, ['major'], true);
      const fix = { op: 'fix_task', ids: tainted, task: taskItem('t3') };
      await setFindings(c, plan.lead, plan, fix);
      const tasks = await readPlanTasks(c, U, plan.id);
      expect(tasks.map((t) => [t['id'], t['tainted']])).toEqual([
        ['t1', false],
        ['t2', false],
        ['t3', true],
      ]);
      expect(await readRows(c, tainted)).toEqual([expect.objectContaining({ tainted: true })]);
      expect(await readPlan(c, U, plan.id)).toMatchObject({ tainted: false });
    });
  });

  it('re-applies cleanly on top of an already migrated database', async () => {
    await planTx(async (c) => {
      const sql = readFileSync(resolve(migrationsDir, FUNCTIONS_FILE), 'utf8');
      await reapplyMigrationSql(c, sql);
      await reapplyMigrationSql(c, sql);
    });
  });
});
