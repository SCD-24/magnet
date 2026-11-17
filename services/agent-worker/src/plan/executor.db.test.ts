import { afterAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { ulid } from 'ulid';
import { withUserContext } from '@magnet/db';
import { runPlanCall } from './executor.js';
import { EXISTING_PLAN_NOTE } from './render.js';
import type { PlanStep } from './executor.js';

const dbUrl = process.env['DATABASE_URL'] ?? '';
const USER_SQL = 'INSERT INTO registry."user" (id, username) VALUES ($1, $2)';
const AGENT_SQL = `INSERT INTO registry.agent (id, owner_id, status) VALUES ($1, $2, 'active')`;
const TASK_SQL = `INSERT INTO runtime.task (id, owner_agent_id, user_id, mode, delegation_depth)
  VALUES ($1, $2, $3, 'normal', 0)`;
const SHA = 'b'.repeat(40);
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
    const run = async (action: string, input: Json): Promise<Json> => {
      const { result } = await runPlanCall(step, {
        ...{ toolUseId: ulid(), modelName: `plan__${action}`, action, input },
      });
      expect(result.isError, String(result.content)).toBe(false);
      // The wrapped result: the open tag, the JSON on one line, the close tag and the notice.
      return JSON.parse(String(result.content).split('\n')[1]) as Json;
    };
    return { step, run };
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
});
