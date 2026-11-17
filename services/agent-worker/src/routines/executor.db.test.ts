import { afterAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { ulid } from 'ulid';
import { createRoutine, withUserContext } from '@magnet/db';
import type { RoutineFields } from '@magnet/db';
import { executeRoutines, loadAgentRoutines } from './executor.js';

const dbUrl = process.env['DATABASE_URL'] ?? '';
const USER_SQL = 'INSERT INTO registry."user" (id, username) VALUES ($1, $2)';
const AGENT_SQL = `INSERT INTO registry.agent (id, owner_id, status) VALUES ($1, $2, 'active')`;
const NEW_ROUTINE: RoutineFields = {
  ...{ name: 'Digest', kind: 'schedule', cron: '0 9 * * *', timezone: 'UTC' },
  ...{ eventFilter: null, prompt: 'summarise', enabled: true },
};
const ROUTINES_TOOL = { toolRef: 'routines@1:list' };

describe.skipIf(!process.env['DATABASE_URL'])('routine reads (integration)', () => {
  const admin = new pg.Pool({ connectionString: dbUrl });
  // The worker's own role cannot read scheduling.routine; the executor switches role itself.
  const worker = new pg.Pool({ connectionString: dbUrl });
  worker.on('connect', (c) => void c.query('SET ROLE agent_worker_writer'));
  afterAll(async () => {
    await Promise.all([worker.end(), admin.end()]);
  });

  /** A fresh user owning agents `a` (the caller) and `other`, each with one routine. */
  async function seed() {
    const [userId, a, other] = [ulid(), ulid(), ulid()] as const;
    const mine = await withUserContext(admin, userId, async (c) => {
      await c.query(USER_SQL, [userId, `rt-${userId}`]);
      await c.query(AGENT_SQL, [a, userId]);
      await c.query(AGENT_SQL, [other, userId]);
      await createRoutine(c, { ...NEW_ROUTINE, userId, agentId: other, promptAuthor: 'user' });
      return createRoutine(c, { ...NEW_ROUTINE, userId, agentId: a, promptAuthor: `agent:${a}` });
    });
    return { userId, a, mine };
  }

  it("lists only the calling agent's routines as the worker", async () => {
    const s = await seed();
    const listed = await executeRoutines({
      ...{ pool: worker, userId: s.userId, agentId: s.a, taskId: ulid(), unattended: true },
      ...{ requestId: ulid(), decisionId: ulid(), toolRef: ROUTINES_TOOL.toolRef },
      ...{ action: 'list', input: {} },
    });
    expect(listed).toEqual({
      ok: true,
      result: {
        routines: [
          {
            ...{ id: s.mine.id, name: 'Digest', cron: '0 9 * * *', timezone: 'UTC' },
            ...{ enabled: true, next_fire_at: expect.any(String) as unknown, prompt: 'summarise' },
            delivery: 'chat',
          },
        ],
      },
    });
  });

  it("loads the calling agent's routines for the step context only with a routines tool", async () => {
    const s = await seed();
    const scope = { pool: worker, userId: s.userId, agentId: s.a };
    const loaded = await loadAgentRoutines({ ...scope, tools: [ROUTINES_TOOL] });
    expect(loaded).toEqual({ ok: true, routines: [expect.objectContaining({ id: s.mine.id })] });
    expect(await loadAgentRoutines({ ...scope, tools: [] })).toBeUndefined();
  });
});
