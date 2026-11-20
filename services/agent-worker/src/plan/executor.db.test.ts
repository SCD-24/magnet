import { afterAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { ulid } from 'ulid';
import { withUserContext } from '@magnet/db';
import { runPlanCall } from './executor.js';
import { EXISTING_PLAN_NOTE, FINDING_NEXT, RECORD_REVIEW_NEXT, refusalText } from './render.js';
import type { PlanStep } from './executor.js';

const dbUrl = process.env['DATABASE_URL'] ?? '';
const USER_SQL = 'INSERT INTO registry."user" (id, username) VALUES ($1, $2)';
const AGENT_SQL = `INSERT INTO registry.agent (id, owner_id, status) VALUES ($1, $2, 'active')`;
const TASK_SQL = `INSERT INTO runtime.task (id, owner_agent_id, user_id, mode, delegation_depth)
  VALUES ($1, $2, $3, 'normal', 0)`;
const REVIEWER_SQL = `INSERT INTO runtime.sub_agent (id, user_id, agent_id, parent_task_id,
    root_task_id, child_task_id, depth, name, brief, tools_ceiling, status, plan_id, review_id)
  VALUES ($1, $2, $3, $4, $4, $5, 1, 'reviewer', 'b', '[]', 'running', $6, $7)`;
const WORKSPACE_SQL = `INSERT INTO runtime.sub_agent (id, user_id, agent_id, parent_task_id,
    root_task_id, child_task_id, depth, name, brief, tools_ceiling, status, plan_id, plan_task_id,
    isolation, workspace_repo, workspace_kind, workspace_branch, workspace_path, workspace_state)
  VALUES ($1, $2, $3, $4, $4, $5, 1, 'worker', 'b', '[]', 'running', $6, 't1',
    'workspace', '~/proj/app', 'worktree', $7, $8, $9)`;
/** MIGRATION_LOCK_KEY of packages/db/src/migrate.ts. */
const MIGRATION_LOCK_KEY = 7_421_001;
const SHA = 'b'.repeat(40);
const BASE_SHA = 'a'.repeat(40);
const TASK = {
  ...{ id: 't1', wave: 1, title: 'Parse empty input', brief: 'Accept empty input.' },
  ...{ files: ['src/parse.ts'], complexity: 'low', done_when: 'Empty input parses.' },
};
const CREATE = {
  repo: '~/proj/app',
  request: 'Fix the parser.',
  goal: 'It parses.',
  tasks: [TASK],
};

type Json = Record<string, unknown>;
interface Summary {
  id: string;
  status: string;
  repo_label: string;
  tasks: { id: string; status: string }[];
}

describe.skipIf(!process.env['DATABASE_URL'])('runPlanCall (integration)', () => {
  const admin = new pg.Pool({ connectionString: dbUrl });
  // The worker's own role cannot run the plan functions; the executor switches role itself.
  const worker = new pg.Pool({ connectionString: dbUrl });
  worker.on('connect', (c) => void c.query('SET ROLE agent_worker_writer'));
  afterAll(async () => {
    await Promise.all([worker.end(), admin.end()]);
  });

  /** A fresh tenant with one agent and one runtime task, and a helper running plan actions. */
  async function seed() {
    const [userId, agentId, taskId] = [ulid(), ulid(), ulid()] as const;
    await withUserContext(admin, userId, async (c) => {
      await c.query(USER_SQL, [userId, `pl-${userId}`]);
      await c.query(AGENT_SQL, [agentId, userId]);
      await c.query(TASK_SQL, [taskId, agentId, userId]);
    });
    const step: PlanStep = { pool: worker, userId, agentId, taskId, tools: [] };
    return { step, run: (action: string, input: Json) => runOk(step, action, input) };
  }

  /** Run one plan use of `step` that must end in a tool result. */
  async function call(step: PlanStep, action: string, input: Json) {
    const out = await runPlanCall(step, {
      ...{ toolUseId: ulid(), modelName: `plan__${action}`, action, input },
    });
    if (!('result' in out)) throw new Error('expected a tool result');
    return out.result;
  }

  /** Run one plan use that must succeed, and return its unwrapped result. */
  async function runOk(step: PlanStep, action: string, input: Json): Promise<Json> {
    const result = await call(step, action, input);
    expect(result.isError, String(result.content)).toBe(false);
    // The wrapped result: the open tag, the JSON on one line, the close tag and the notice.
    return JSON.parse(String(result.content).split('\n')[1]) as Json;
  }

  /** Run one plan use that must be refused, and return its error text. */
  async function refused(step: PlanStep, action: string, input: Json): Promise<string> {
    const result = await call(step, action, input);
    expect(result.isError).toBe(true);
    return String(result.content);
  }

  /** Start the reviewer of a review as the runtime does: its task, its row and the started mark. */
  async function startReviewer(lead: PlanStep, planId: string, reviewId: string) {
    const { userId, agentId } = lead;
    const taskId = ulid();
    await withUserContext(admin, userId, async (c) => {
      await c.query(TASK_SQL, [taskId, agentId, userId]);
      await c.query(REVIEWER_SQL, [ulid(), userId, agentId, lead.taskId, taskId, planId, reviewId]);
      await c.query('SET LOCAL ROLE runtime_service');
      await c.query('SELECT runtime.plan_review_started($1)', [taskId]);
    });
    const step: PlanStep = { pool: worker, userId, agentId, taskId, tools: [] };
    return step;
  }

  /** A plan with a base whose only task is done at SHA, and a review of SHA requested. */
  async function reviewedPlan() {
    const s = await seed();
    const { id } = (await s.run('create', { ...CREATE, base_sha: BASE_SHA }))['plan'] as Summary;
    await s.run('task', { plan: id, op: 'start', ids: ['t1'] });
    const checks = [{ command: 'pnpm test', exit_code: 0 }];
    await s.run('verify', { plan: id, scope: 'plan', commit: SHA, checks });
    const input = { plan: id, commit: SHA };
    const out = await runPlanCall(s.step, {
      ...{ toolUseId: ulid(), modelName: 'plan__review', action: 'review', input },
    });
    if (!('spawn' in out)) throw new Error(`expected a spawn: ${String(out.result.content)}`);
    expect(out.spawn.input).toEqual({});
    return { ...s, id, reviewId: out.spawn.review!.reviewId };
  }

  it('creates a plan, shows it, and returns the same plan on a second create', async () => {
    const s = await seed();
    const created = await s.run('create', CREATE);
    expect(created['created']).toBe(true);
    const plan = created['plan'] as Summary;
    expect(plan).toMatchObject({ status: 'open', repo_label: 'app' });
    expect(s.step.executed).toBe(true);
    const shown = await s.run('show', { plan: plan.id });
    expect(shown).toMatchObject({ view: 'summary', tainted: false });
    expect(shown['plan']).toMatchObject({ id: plan.id, request: 'Fix the parser.' });
    const again = await s.run('create', { ...CREATE, goal: 'Something else.' });
    expect(again).toEqual({ plan, created: false, note: EXISTING_PLAN_NOTE });
  });

  it('marks a started task done on a passing verify, then ships a local plan', async () => {
    const s = await seed();
    const { id } = (await s.run('create', CREATE))['plan'] as Summary;
    await s.run('task', { plan: id, op: 'start', ids: ['t1'] });
    const checks = [{ command: 'pnpm test', exit_code: 0 }];
    const verified = await s.run('verify', { plan: id, scope: 'plan', commit: SHA, checks });
    expect(verified).toMatchObject({ passed: true, done: ['t1'], escalate: false });
    expect((verified['plan'] as Summary).tasks).toEqual([
      expect.objectContaining({ id: 't1', status: 'done' }),
    ]);
    const ready = await s.run('ship', { plan: id });
    expect(ready).toMatchObject({ mode: 'local', plan: { status: 'ready_to_ship' } });
    const shipped = await s.run('ship', { plan: id, result: {} });
    expect(shipped).toMatchObject({ mode: 'local', plan: { status: 'shipped' } });
  });

  /**
   * Add one sub-agent row of the lead with a workspace. The transaction takes the migration lock
   * first; the rows belong to a fresh tenant and are left in place, as the tenant is.
   */
  async function addWorkspace(lead: PlanStep, planId: string, state: string, branch: string) {
    const { userId, agentId } = lead;
    const taskId = ulid();
    await withUserContext(admin, userId, async (c) => {
      await c.query('SELECT pg_advisory_xact_lock($1)', [MIGRATION_LOCK_KEY]);
      await c.query(TASK_SQL, [taskId, agentId, userId]);
      const params = [ulid(), userId, agentId, lead.taskId, taskId, planId];
      await c.query(WORKSPACE_SQL, [...params, branch, `~/.sub-agents/${branch}`, state]);
    });
  }

  it('lists the kept and the failed sub-agent folders at abandon, not the merged one', async () => {
    const s = await seed();
    const { id } = (await s.run('create', CREATE))['plan'] as Summary;
    await addWorkspace(s.step, id, 'kept', 'sub/kept');
    await addWorkspace(s.step, id, 'merged', 'sub/merged');
    await addWorkspace(s.step, id, 'failed', 'sub/failed');
    const out = await s.run('state', { plan: id, to: 'abandon' });
    const left = out['left'] as { branch: string; state: string; task: string }[];
    expect(left.map(({ state, task }) => ({ state, task }))).toEqual([
      { state: 'kept', task: 't1' },
      { state: 'failed', task: 't1' },
    ]);
    expect(left[0]).toMatchObject({ branch: 'sub/kept', path: '~/.sub-agents/sub/kept' });
    expect(left[1]?.branch).toMatch(/^sub\/[0-9a-z]{26}$/);
    expect(String(out['next'])).toContain('nothing was deleted');
    expect(String(out['next'])).toContain('may exist');
    expect(String(out['next'])).not.toContain('sub/merged');
  });

  it('records a review once, from its reviewer only, and fixes its blocking finding', async () => {
    const s = await reviewedPlan();
    const reviewer = await startReviewer(s.step, s.id, s.reviewId);
    const findings = [{ severity: 'blocking', text: 'Empty input still throws.' }];
    const record = { verdict: 'changes_requested', summary: 'One blocker.', findings };
    const recorded = await runOk(reviewer, 'record_review', record);
    expect(recorded).toEqual({
      ...{ review_id: s.reviewId, verdict: 'changes_requested', findings: 1 },
      next: RECORD_REVIEW_NEXT,
    });
    const again = await refused(reviewer, 'record_review', record);
    expect(again).toBe(refusalText('plan_review_state'));
    const lead = await refused(s.step, 'record_review', record);
    expect(lead).toBe(refusalText('plan_reviewer_only'));
    const ship = await refused(s.step, 'ship', { plan: s.id });
    expect(ship).toBe(refusalText('plan_finding_open'));
    const shown = await s.run('show', { plan: s.id, view: 'findings' });
    const [finding] = shown['findings'] as { id: string; severity: string; status: string }[];
    expect(finding).toMatchObject({ severity: 'blocking', status: 'open' });
    const task = { ...TASK, id: 't2', title: 'Fix the review finding' };
    const fixed = await s.run('finding', { plan: s.id, op: 'fix_task', ids: [finding.id], task });
    expect(fixed).toMatchObject({ findings: [{ id: finding.id, status: 'fix_task' }] });
    expect(fixed['next']).toBe(FINDING_NEXT.fix_task);
    expect((fixed['plan'] as Summary).tasks).toEqual([
      expect.objectContaining({ id: 't1', status: 'done' }),
      expect.objectContaining({ id: 't2', status: 'open' }),
    ]);
  });
});
