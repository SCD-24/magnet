import { afterAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { ulid } from 'ulid';
import { withUserContext } from '@magnet/db';
import { executeSkills, UNKNOWN_SKILL } from './executor.js';

const dbUrl = process.env['DATABASE_URL'] ?? '';
const USER_SQL = 'INSERT INTO registry."user" (id, username) VALUES ($1, $2)';
const AGENT_SQL = `INSERT INTO registry.agent (id, owner_id, status) VALUES ($1, $2, 'active')`;
const SKILL_SQL = `INSERT INTO runtime.user_skills (user_id, key, builtin, name, description, instructions)
  VALUES ($1, 'my-skill', false, 'Mine', 'A custom skill', 'Step one.')`;
const OPTOUT_SQL = `INSERT INTO runtime.agent_skill_optouts (user_id, agent_id, skill_key)
  VALUES ($1, $2, 'my-skill')`;

describe.skipIf(!process.env['DATABASE_URL'])('executeSkills (integration)', () => {
  const admin = new pg.Pool({ connectionString: dbUrl });
  // The worker's own role cannot read the skill tables; the executor switches role itself.
  const worker = new pg.Pool({ connectionString: dbUrl });
  worker.on('connect', (c) => void c.query('SET ROLE agent_worker_writer'));
  const seededUsers: string[] = [];
  afterAll(async () => {
    try {
      if (seededUsers.length > 0) {
        await admin.query('DELETE FROM runtime.agent_skill_optouts WHERE user_id = ANY($1)', [
          seededUsers,
        ]);
        await admin.query('DELETE FROM runtime.user_skills WHERE user_id = ANY($1)', [seededUsers]);
        await admin.query('DELETE FROM registry.agent WHERE owner_id = ANY($1)', [seededUsers]);
        await admin.query('DELETE FROM registry."user" WHERE id = ANY($1)', [seededUsers]);
      }
    } finally {
      await Promise.all([worker.end(), admin.end()]);
    }
  });

  /** A fresh user with a custom skill and agents `a` and `optedOut` (opted out of it). */
  async function seed() {
    const [userId, a, optedOut] = [ulid(), ulid(), ulid()] as const;
    seededUsers.push(userId);
    await withUserContext(admin, userId, async (c) => {
      await c.query(USER_SQL, [userId, `sk-${userId}`]);
      await c.query(AGENT_SQL, [a, userId]);
      await c.query(AGENT_SQL, [optedOut, userId]);
      await c.query(SKILL_SQL, [userId]);
      await c.query(OPTOUT_SQL, [userId, optedOut]);
    });
    const run = (agentId: string, name: string, user = userId) =>
      executeSkills({ pool: worker, userId: user, agentId, action: 'read', input: { name } });
    return { userId, a, optedOut, run };
  }

  it("returns the instructions of the user's own skill", async () => {
    const s = await seed();
    expect(await s.run(s.a, 'my-skill')).toEqual({
      ok: true,
      result: { instructions: 'Step one.' },
    });
  });

  it('returns unknown_skill for an unknown key and for an opted-out agent', async () => {
    const s = await seed();
    const unknown = { ok: true, result: { error: UNKNOWN_SKILL } };
    expect(await s.run(s.a, 'missing')).toEqual(unknown);
    expect(await s.run(s.optedOut, 'my-skill')).toEqual(unknown);
  });

  it("cannot read another user's skill (row-level security)", async () => {
    const owner = await seed();
    const other = await seed();
    const out = await owner.run(owner.a, 'my-skill', other.userId);
    expect(out).toEqual({ ok: true, result: { error: UNKNOWN_SKILL } });
  });
});
