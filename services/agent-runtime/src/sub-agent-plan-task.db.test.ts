import { withUserContext } from '@magnet/db';
import { Outcome } from '@magnet/guard-proto';
import type { ActionOutcome } from '@magnet/guard-proto';
import type { PrepareSubAgentInput, SpawnToolInput } from '@magnet/runtime-contracts';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ulid } from 'ulid';
import { prepareSubAgent } from './sub-agent.js';
import { planTaskRefusal } from './sub-agent-plan-task.js';
import type { Parent } from './sub-agent-types.js';

const DATABASE_URL = process.env['DATABASE_URL'];
const TIMEOUT_MS = 30_000;
const NO_TASK = 'plan_task: no such task in an open plan of this agent';
const ALLOW = { outcome: Outcome.ALLOW, approvalId: '', reason: '' } as ActionOutcome;
const LEAD: Parent = {
  task: {
    hop: 0,
    correlationId: null,
    threadId: undefined,
    delegationDepth: 0,
    parentInRoom: false,
  },
  sub: undefined,
};

describe.skipIf(!DATABASE_URL)('spawn plan_task against postgres', () => {
  const admin = new pg.Pool({ connectionString: DATABASE_URL });
  const runtime = new pg.Pool({ connectionString: DATABASE_URL });
  runtime.on('connect', (c) => void c.query('SET ROLE runtime_service'));
  const [userA, userB, agentA, otherAgent, agentB] = [ulid(), ulid(), ulid(), ulid(), ulid()];
  const [openPlan, shippedPlan, otherAgentPlan, planB] = [ulid(), ulid(), ulid(), ulid()];

  const addPlan = (c: pg.PoolClient, plan: { id: string; user: string; agent: string }) =>
    c.query(
      `INSERT INTO runtime.plan (id, user_id, agent_id, repo_key, repo_label, request, goal, status)
       VALUES ($1, $2, $3, $4, 'repo', 'do it', 'done', $5)`,
      [plan.id, plan.user, plan.agent, `repo-${plan.id}`, 'open'],
    );
  const addTask = (c: pg.PoolClient, plan: string, user: string, id: string, status: string) =>
    c.query(
      `INSERT INTO runtime.plan_task (plan_id, id, user_id, wave, position, title, brief, done_when, status)
       VALUES ($1, $2, $3, 1, 1, 't', 'b', 'w', $4)`,
      [plan, id, user, status],
    );

  const seedUser = async (c: pg.PoolClient, user: string, agents: string[]) => {
    await c.query('INSERT INTO registry."user" (id, username) VALUES ($1, $2)', [
      user,
      `plan-${user}`,
    ]);
    for (const a of agents) {
      await c.query(`INSERT INTO registry.agent (id, owner_id, status) VALUES ($1, $2, 'active')`, [
        a,
        user,
      ]);
    }
  };

  beforeAll(async () => {
    await withUserContext(admin, userA, async (c) => {
      await seedUser(c, userA, [agentA, otherAgent]);
      await addPlan(c, { id: openPlan, user: userA, agent: agentA });
      await addPlan(c, { id: shippedPlan, user: userA, agent: agentA });
      await addPlan(c, { id: otherAgentPlan, user: userA, agent: otherAgent });
      await c.query(`UPDATE runtime.plan SET status = 'shipped' WHERE id = $1`, [shippedPlan]);
      await addTask(c, openPlan, userA, 'n1-open', 'open');
      await addTask(c, openPlan, userA, 'n2-started', 'started');
      await addTask(c, openPlan, userA, 'n3-done', 'done');
      await addTask(c, shippedPlan, userA, 'n1-open', 'open');
      await addTask(c, otherAgentPlan, userA, 'n1-open', 'open');
    });
    await withUserContext(admin, userB, async (c) => {
      await seedUser(c, userB, [agentB]);
      await addPlan(c, { id: planB, user: userB, agent: agentB });
      await addTask(c, planB, userB, 'n1-open', 'open');
    });
  }, TIMEOUT_MS);

  afterAll(async () => {
    await runtime.end();
    await admin.end();
  });

  const check = (user: string, agent: string, plan: string, task: string) => {
    const input = { userId: user, taskId: ulid(), parentAgentId: agent } as PrepareSubAgentInput;
    const call: SpawnToolInput = {
      ...{ name: 'n', brief: 'b', tools: [], skills: [] },
      plan_task: { plan, task },
    };
    return withUserContext(runtime, user, (c) => planTaskRefusal(c, input, call, LEAD));
  };

  it('passes an open or started task of an open plan of the spawning agent', async () => {
    expect(await check(userA, agentA, openPlan, 'n1-open')).toBeUndefined();
    expect(await check(userA, agentA, openPlan, 'n2-started')).toBeUndefined();
  });

  it('refuses a done task, a shipped plan, another agent plan and a missing task', async () => {
    expect(await check(userA, agentA, openPlan, 'n3-done')).toBe(NO_TASK);
    expect(await check(userA, agentA, shippedPlan, 'n1-open')).toBe(NO_TASK);
    expect(await check(userA, agentA, otherAgentPlan, 'n1-open')).toBe(NO_TASK);
    expect(await check(userA, agentA, openPlan, 'n9-none')).toBe(NO_TASK);
  });

  it('keeps each tenant to its own plans', async () => {
    expect(await check(userB, agentB, planB, 'n1-open')).toBeUndefined();
    expect(await check(userA, agentB, planB, 'n1-open')).toBe(NO_TASK);
    expect(await check(userB, agentA, openPlan, 'n1-open')).toBe(NO_TASK);
  });

  it(
    'stores the plan and task on the sub-agent row of a spawn that names them',
    async () => {
      const root = ulid();
      await withUserContext(runtime, userA, (c) =>
        c.query(
          `INSERT INTO runtime.task
             (id, owner_agent_id, goal, status, workflow_id, user_id, mode, delegation_depth,
              source_event_id, requested_by, hop, correlation_id)
           VALUES ($1, $2, 'Respond', 'running', $3, $4, 'normal', 0, $5, 'user', 0, NULL)`,
          [root, agentA, `task-${root}`, userA, ulid()],
        ),
      );
      const prepare = prepareSubAgent({
        ...{
          pool: runtime,
          agents: { getAgent: () => Promise.resolve({ tools: [], definitionVersion: '1' }) },
        },
        ...{ guard: { proposeAction: () => Promise.resolve(ALLOW) }, newId: ulid },
        limits: { maxConcurrent: 20, maxDepth: 2, maxTotal: 50 },
      });
      const input = {
        ...{ name: 'builder', brief: 'build it', tools: [], skills: [] },
        plan_task: { plan: openPlan, task: 'n1-open' },
      };
      const out = await prepare({
        ...{ userId: userA, taskId: root, parentAgentId: agentA, definitionVersion: '1' },
        ...{ requestId: ulid(), input },
      });
      if (out.status !== 'started') throw new Error(JSON.stringify(out));
      const rows = await withUserContext(admin, userA, async (c) => {
        const sql = 'SELECT plan_id, plan_task_id, review_id FROM runtime.sub_agent WHERE id = $1';
        return (await c.query(sql, [out.subAgentId])).rows;
      });
      expect(rows).toEqual([{ plan_id: openPlan, plan_task_id: 'n1-open', review_id: null }]);
    },
    TIMEOUT_MS,
  );
});
