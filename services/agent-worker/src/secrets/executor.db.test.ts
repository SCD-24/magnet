import { afterAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { ulid } from 'ulid';
import { withUserContext } from '@magnet/db';
import { executeSecrets } from './executor.js';

const dbUrl = process.env['DATABASE_URL'] ?? '';
const USER_SQL = 'INSERT INTO registry."user" (id, username) VALUES ($1, $2)';
const AGENT_SQL = `INSERT INTO registry.agent (id, owner_id, status) VALUES ($1, $2, 'active')`;
const REQUEST = { name: 'github', host: 'api.github.com', scheme: 'bearer', reason: 'read repos' };
const STORED_SQL =
  'SELECT requested_by_agent, task_id, status FROM runtime.user_secret WHERE user_id = $1';

describe.skipIf(!process.env['DATABASE_URL'])('executeSecrets (integration)', () => {
  const admin = new pg.Pool({ connectionString: dbUrl });
  // The worker's own role cannot touch the secret table; the executor switches role itself.
  const worker = new pg.Pool({ connectionString: dbUrl });
  worker.on('connect', (c) => void c.query('SET ROLE agent_worker_writer'));
  const seededUsers: string[] = [];
  afterAll(async () => {
    try {
      if (seededUsers.length > 0) {
        await admin.query('DELETE FROM runtime.user_secret WHERE user_id = ANY($1)', [seededUsers]);
        await admin.query('DELETE FROM registry.agent WHERE owner_id = ANY($1)', [seededUsers]);
        await admin.query('DELETE FROM registry."user" WHERE id = ANY($1)', [seededUsers]);
      }
    } finally {
      await Promise.all([worker.end(), admin.end()]);
    }
  });

  /** A fresh user with one agent, and runners for its tool calls. */
  async function seed() {
    const [userId, agentId] = [ulid(), ulid()] as const;
    seededUsers.push(userId);
    await withUserContext(admin, userId, async (c) => {
      await c.query(USER_SQL, [userId, `se-${userId}`]);
      await c.query(AGENT_SQL, [agentId, userId]);
    });
    const run = (action: string, input: Record<string, unknown> = {}) =>
      executeSecrets({ pool: worker, userId, agentId, taskId: 'task-1', action, input });
    const stored = () =>
      withUserContext(admin, userId, async (c) => (await c.query(STORED_SQL, [userId])).rows);
    return { userId, agentId, run, stored };
  }

  it('stores a pending request with the agent and task ids, and a repeat adds no row', async () => {
    const s = await seed();
    expect(await s.run('request', REQUEST)).toMatchObject({
      ok: true,
      result: { status: 'pending' },
    });
    expect(await s.run('request', REQUEST)).toMatchObject({
      ok: true,
      result: { status: 'pending' },
    });
    expect(await s.stored()).toEqual([
      { requested_by_agent: s.agentId, task_id: 'task-1', status: 'pending' },
    ]);
  });

  it('refuses a second active secret on the same host', async () => {
    const s = await seed();
    await s.run('request', REQUEST);
    const out = await s.run('request', { ...REQUEST, name: 'other' });
    expect(out).toEqual({ ok: false, text: expect.stringContaining('conflict:') });
    expect(await s.stored()).toHaveLength(1);
  });

  it("lists only the caller's own secrets, as metadata (row-level security)", async () => {
    const mine = await seed();
    const other = await seed();
    await mine.run('request', REQUEST);
    await other.run('request', { ...REQUEST, name: 'theirs', host: 'api.other.com' });
    expect(await mine.run('list')).toEqual({
      ok: true,
      result: {
        secrets: [{ name: 'github', host: 'api.github.com', scheme: 'bearer', status: 'pending' }],
      },
    });
  });

  it("does not see another user's name or host as taken", async () => {
    const mine = await seed();
    const other = await seed();
    await other.run('request', REQUEST);
    expect(await mine.run('request', REQUEST)).toMatchObject({
      ok: true,
      result: { status: 'pending' },
    });
  });
});
