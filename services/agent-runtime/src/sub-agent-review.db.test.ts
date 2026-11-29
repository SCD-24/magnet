import { withUserContext } from '@magnet/db';
import { Outcome } from '@magnet/guard-proto';
import type { ActionOutcome } from '@magnet/guard-proto';
import type { PrepareSubAgentResult } from '@magnet/runtime-contracts';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ulid } from 'ulid';
import { REVIEW_RULES } from './review-header.js';
import { prepareSubAgent } from './sub-agent.js';

const DATABASE_URL = process.env['DATABASE_URL'];
const TIMEOUT_MS = 30_000;
const ALLOW = { outcome: Outcome.ALLOW, approvalId: '', reason: '' } as ActionOutcome;
/** What a lead needs to start a reviewer, plus one tool a reviewer never gets. */
const TOOLS = [
  { toolId: 'files', version: 1, actions: ['read', 'write'] },
  { toolId: 'plan', version: 1, actions: ['show', 'record_review', 'review'] },
];

describe.skipIf(!DATABASE_URL)('plan review spawn against postgres', () => {
  const admin = new pg.Pool({ connectionString: DATABASE_URL });
  const runtime = new pg.Pool({ connectionString: DATABASE_URL });
  runtime.on('connect', (c) => void c.query('SET ROLE runtime_service'));
  const [userA, userB, agentA, agentB] = [ulid(), ulid(), ulid(), ulid()];
  const [planA, taintedPlan, planB] = [ulid(), ulid(), ulid()];
  const [rootA, rootB] = [ulid(), ulid()];

  const seedUser = async (c: pg.PoolClient, user: string, agent: string, root: string) => {
    await c.query('INSERT INTO registry."user" (id, username) VALUES ($1, $2)', [
      user,
      `review-${user}`,
    ]);
    await c.query(`INSERT INTO registry.agent (id, owner_id, status) VALUES ($1, $2, 'active')`, [
      agent,
      user,
    ]);
    await c.query(
      `INSERT INTO runtime.task
         (id, owner_agent_id, goal, status, workflow_id, user_id, mode, delegation_depth,
          source_event_id, requested_by, hop, correlation_id)
       VALUES ($1, $2, 'Respond', 'running', $3, $4, 'normal', 0, $5, 'user', 0, NULL)`,
      [root, agent, `task-${root}`, user, ulid()],
    );
  };
  const addPlan = async (
    c: pg.PoolClient,
    plan: { id: string; user: string; agent: string; tainted?: boolean },
  ) => {
    await c.query(
      `INSERT INTO runtime.plan (id, user_id, agent_id, repo_key, repo_label, request, goal, tainted)
       VALUES ($1, $2, $3, $4, 'repo', 'do it', 'ship the parser', $5)`,
      [plan.id, plan.user, plan.agent, `repo-${plan.id}`, plan.tainted === true],
    );
    await c.query(
      `INSERT INTO runtime.plan_task (plan_id, id, user_id, wave, position, title, brief, done_when)
       VALUES ($1, 'n1-build', $2, 1, 1, 'Build', 'b', 'tests pass')`,
      [plan.id, plan.user],
    );
  };
  /** A requested review of the plan, as runtime.plan_request_review stores one. */
  const addReview = async (user: string, plan: string): Promise<string> => {
    const id = ulid();
    await withUserContext(admin, user, (c) =>
      c.query(
        `INSERT INTO runtime.plan_review (id, plan_id, user_id, commit_sha, base_sha, status)
         VALUES ($1, $2, $3, $4, $5, 'requested')`,
        [id, plan, user, 'b'.repeat(40), 'a'.repeat(40)],
      ),
    );
    return id;
  };

  beforeAll(async () => {
    await withUserContext(admin, userA, async (c) => {
      await seedUser(c, userA, agentA, rootA);
      await addPlan(c, { id: planA, user: userA, agent: agentA });
      await addPlan(c, { id: taintedPlan, user: userA, agent: agentA, tainted: true });
    });
    await withUserContext(admin, userB, async (c) => {
      await seedUser(c, userB, agentB, rootB);
      await addPlan(c, { id: planB, user: userB, agent: agentB });
    });
  }, TIMEOUT_MS);

  afterAll(async () => {
    await runtime.end();
    await admin.end();
  });

  const prepare = prepareSubAgent({
    ...{
      pool: runtime,
      agents: { getAgent: () => Promise.resolve({ tools: TOOLS, definitionVersion: '1' }) },
    },
    ...{ guard: { proposeAction: () => Promise.resolve(ALLOW) }, newId: ulid },
    limits: { maxConcurrent: 20, maxDepth: 2, maxTotal: 50 },
  });
  /** User A's lead starts the reviewer of `reviewId`. */
  const start = (reviewId: string): Promise<PrepareSubAgentResult> =>
    prepare({
      ...{ userId: userA, taskId: rootA, parentAgentId: agentA, definitionVersion: '1' },
      ...{ requestId: reviewId, input: {}, review: { reviewId } },
    });
  const started = async (reviewId: string) => {
    const out = await start(reviewId);
    if (out.status !== 'started') throw new Error(JSON.stringify(out));
    return out;
  };
  const rowsOf = (user: string, sql: string, params: unknown[]) =>
    withUserContext(admin, user, async (c) => (await c.query(sql, params)).rows);
  const reviewOf = (user: string, id: string) =>
    rowsOf(user, 'SELECT status, sub_agent_id FROM runtime.plan_review WHERE id = $1', [id]);
  const reviewersOf = (reviewId: string) =>
    rowsOf(
      userA,
      `SELECT id, child_task_id, plan_id, plan_task_id, name, tools_ceiling
       FROM runtime.sub_agent WHERE review_id = $1`,
      [reviewId],
    );

  it(
    'makes a requested review running under the inserted reviewer row',
    async () => {
      const reviewId = await addReview(userA, planA);
      const out = await started(reviewId);
      expect(out.childInput.userText?.startsWith(REVIEW_RULES)).toBe(true);
      expect(await reviewOf(userA, reviewId)).toEqual([
        { status: 'running', sub_agent_id: out.subAgentId },
      ]);
      expect(await reviewersOf(reviewId)).toEqual([
        {
          ...{ id: out.subAgentId, child_task_id: out.childTaskId, plan_id: planA },
          ...{ plan_task_id: null, name: 'reviewer' },
          tools_ceiling: [
            { tool_id: 'files', actions: ['read'] },
            { tool_id: 'plan', actions: ['record_review', 'show'] },
          ],
        },
      ]);
    },
    TIMEOUT_MS,
  );

  it(
    'returns the same child for a second prepare of the request and changes nothing',
    async () => {
      const reviewId = await addReview(userA, planA);
      const first = await started(reviewId);
      const again = await started(reviewId);
      expect(again).toEqual(first);
      expect(await reviewersOf(reviewId)).toHaveLength(1);
      expect(await reviewOf(userA, reviewId)).toEqual([
        { status: 'running', sub_agent_id: first.subAgentId },
      ]);
    },
    TIMEOUT_MS,
  );

  it(
    "answers unknown review for another tenant's review and leaves it requested",
    async () => {
      const foreign = await addReview(userB, planB);
      expect(await start(foreign)).toEqual({ status: 'rejected', error: 'review: unknown review' });
      expect(await reviewOf(userB, foreign)).toEqual([{ status: 'requested', sub_agent_id: null }]);
      expect(await reviewersOf(foreign)).toEqual([]);
    },
    TIMEOUT_MS,
  );

  it(
    'marks the child task tainted when the plan row is',
    async () => {
      const tainted = await started(await addReview(userA, taintedPlan));
      const clean = await started(await addReview(userA, planA));
      const taintOf = async (taskId: string) =>
        (await rowsOf(userA, 'SELECT inherited_taint FROM runtime.task WHERE id = $1', [taskId]))[0]
          ?.inherited_taint as string[] | null;
      expect(await taintOf(tainted.childTaskId)).toContain('web');
      expect((await taintOf(clean.childTaskId)) ?? []).not.toContain('web');
    },
    TIMEOUT_MS,
  );
});
