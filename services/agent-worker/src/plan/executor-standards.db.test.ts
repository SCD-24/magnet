import { afterAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { ulid } from 'ulid';
import { withUserContext } from '@magnet/db';
import { runPlanCall } from './executor.js';
import type { PlanStep } from './executor.js';

const dbUrl = process.env['DATABASE_URL'] ?? '';
const USER_SQL = 'INSERT INTO registry."user" (id, username) VALUES ($1, $2)';
const AGENT_SQL = `INSERT INTO registry.agent (id, owner_id, status) VALUES ($1, $2, 'active')`;
const TASK_SQL = `INSERT INTO runtime.task (id, owner_agent_id, user_id, mode, delegation_depth)
  VALUES ($1, $2, $3, 'normal', 0)`;
/** MIGRATION_LOCK_KEY of packages/db/src/migrate.ts. */
const MIGRATION_LOCK_KEY = 7_421_001;
const CREATE = {
  repo: '~/proj/app',
  request: 'Fix the parser.',
  goal: 'It parses.',
  tasks: [
    {
      ...{ id: 't1', wave: 1, title: 'Parse empty input', brief: 'Accept empty input.' },
      ...{ files: ['src/parse.ts'], complexity: 'low', done_when: 'Empty input parses.' },
    },
  ],
};
const REPO_DOC = { coding: { max_file_lines: 300 } };

type Json = Record<string, unknown>;

describe.skipIf(!process.env['DATABASE_URL'])('plan standards (integration)', () => {
  const admin = new pg.Pool({ connectionString: dbUrl });
  // The worker's own role cannot run the plan functions; the executor switches role itself.
  const worker = new pg.Pool({ connectionString: dbUrl });
  worker.on('connect', (c) => void c.query('SET ROLE agent_worker_writer'));
  afterAll(async () => {
    await Promise.all([worker.end(), admin.end()]);
  });

  /** Run one plan use under the migration lock, taken first; return its unwrapped result. */
  async function run(step: PlanStep, action: string, input: Json): Promise<Json> {
    const lock = await admin.connect();
    await lock.query('SELECT pg_advisory_lock($1)', [MIGRATION_LOCK_KEY]);
    try {
      const out = await runPlanCall(step, {
        ...{ toolUseId: ulid(), modelName: `plan__${action}`, action, input },
      });
      if (!('result' in out)) throw new Error('expected a tool result');
      expect(out.result.isError, String(out.result.content)).toBe(false);
      return JSON.parse(String(out.result.content).split('\n')[1]) as Json;
    } finally {
      await lock.query('SELECT pg_advisory_unlock($1)', [MIGRATION_LOCK_KEY]);
      lock.release();
    }
  }

  /** A fresh tenant with one agent and one runtime task. */
  async function seed(): Promise<PlanStep> {
    const [userId, agentId, taskId] = [ulid(), ulid(), ulid()] as const;
    await withUserContext(admin, userId, async (c) => {
      await c.query('SELECT pg_advisory_xact_lock($1)', [MIGRATION_LOCK_KEY]);
      await c.query(USER_SQL, [userId, `st-${userId}`]);
      await c.query(AGENT_SQL, [agentId, userId]);
      await c.query(TASK_SQL, [taskId, agentId, userId]);
    });
    return { pool: worker, userId, agentId, taskId, tools: [] };
  }

  it('an update with a document is stored, then show brief carries the merged set, tainted', async () => {
    const step = await seed();
    const created = await run(step, 'create', CREATE);
    const id = (created['plan'] as { id: string }).id;
    const updated = await run(step, 'update', { plan: id, repo_standards: REPO_DOC });
    expect(updated['standards']).toMatchObject({ sha256: expect.any(String) });
    const brief = await run(step, 'show', { plan: id, view: 'brief' });
    expect(brief['standards']).toMatchObject({
      groups: { coding: { max_file_lines: { value: 300, source: 'repo' } } },
      rules: expect.anything(),
    });
    expect(brief['tainted']).toBe(true);
    const next = await run(step, 'show', { plan: id, view: 'next' });
    expect(next).not.toHaveProperty('standards');
  });
});
