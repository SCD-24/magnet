/**
 * history.interaction_turn.taint_complete (migration 0339) over real Postgres, as the deployed
 * worker role (agent_worker_writer, RLS forced): a row written without the column reads NULL, the
 * writer's table-level INSERT grant covers the new column, and a worker step stores the flag.
 *
 * Needs a migrated Postgres (`DATABASE_URL`); skipped cleanly without it.
 */
import { createPool, migrate, withUserContext } from '@magnet/db';
import type pg from 'pg';
import { ulid } from 'ulid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createActivities } from './index.js';
import { base, textRes } from './step-harness.js';

const databaseUrl = process.env.DATABASE_URL;
const TEST_ROLE = 'agent_worker_taint_complete_test';
const CREATE_ROLE_SQL = `DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${TEST_ROLE}') THEN
    CREATE ROLE ${TEST_ROLE} NOLOGIN IN ROLE agent_worker_writer;
    IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
      GRANT ${TEST_ROLE} TO CURRENT_USER WITH INHERIT FALSE, SET TRUE;
    END IF;
  END IF;
END $$`;
const OLD_WRITER_SQL = `INSERT INTO history.interaction_turn
  (id, user_id, thread_id, agent_id, role, content, taint, origin)
  VALUES ($1, $2, $3, $4, 'agent', 'old writer', '{}', '[]')`;
const FLAGS_SQL = `SELECT role, taint_complete FROM history.interaction_turn
  WHERE thread_id = $1 ORDER BY role`;

describe.skipIf(databaseUrl === undefined)('turn taint_complete (requires DATABASE_URL)', () => {
  let admin: pg.Pool;
  let worker: pg.Pool;

  const user = async () => {
    const [userId, agentId] = [ulid(), ulid()];
    await withUserContext(admin, userId, async (c) => {
      await c.query('INSERT INTO registry."user" (id, username) VALUES ($1, $2)', [userId, userId]);
      await c.query("INSERT INTO registry.agent (id, owner_id, status) VALUES ($1, $2, 'active')", [
        agentId,
        userId,
      ]);
    });
    return { userId, agentId, threadId: ulid(), taskId: ulid() };
  };
  const flags = (userId: string, threadId: string) =>
    withUserContext(admin, userId, async (c) => (await c.query(FLAGS_SQL, [threadId])).rows);
  const step = (mode: string) =>
    createActivities({
      model: { generate: () => Promise.resolve(textRes('done')) },
      pool: worker,
      guardClientFor: () => ({
        proposeAction: () => Promise.reject(new Error('no tools in this test')),
        closeSecretWindows: () => Promise.resolve(0),
        getGateMode: () => Promise.resolve(mode),
      }),
    });

  beforeAll(async () => {
    await migrate(databaseUrl ?? '');
    admin = createPool(databaseUrl ?? '');
    await admin.query(CREATE_ROLE_SQL);
    worker = createPool(databaseUrl ?? '');
    worker.on('connect', (c) => void c.query(`SET ROLE ${TEST_ROLE}`));
  });
  afterAll(async () => {
    await worker.end();
    await admin.end();
  });

  it('reads NULL on a row inserted without the column, and the column has no default', async () => {
    const { userId, agentId, threadId } = await user();
    await withUserContext(worker, userId, (c) =>
      c.query(OLD_WRITER_SQL, [ulid(), userId, threadId, agentId]),
    );
    expect(await flags(userId, threadId)).toEqual([{ role: 'agent', taint_complete: null }]);
    const def = await admin.query(
      `SELECT column_default FROM information_schema.columns
       WHERE table_schema = 'history' AND table_name = 'interaction_turn' AND column_name = 'taint_complete'`,
    );
    expect(def.rows).toEqual([{ column_default: null }]);
  });

  it('a wake that does not say its labels are complete stores false on both rows, in enforce', async () => {
    const { userId, agentId, threadId, taskId } = await user();
    const input = { ...base, userId, agentId, threadId, taskId };
    expect((await step('enforce').runAgentStep(input)).kind).toBe('replied');
    expect(await flags(userId, threadId)).toEqual([
      { role: 'agent', taint_complete: false },
      { role: 'user', taint_complete: false },
    ]);
  });

  // The agent row is the round's flag: true only in enforce. The user row is the waking turn's own
  // flag, never the round's: a human message inherits no labels, so its empty taint is complete
  // whatever the Guard's mode (infosec ruling W5-2).
  it.each([
    ['off', false],
    ['shadow', false],
    ['enforce', true],
  ])(
    'a human message under a Guard in %s stores taint_complete %s on the reply and true on the user turn',
    async (mode, want) => {
      const { userId, agentId, threadId, taskId } = await user();
      const input = { ...base, userId, agentId, threadId, taskId, taintComplete: true };
      expect((await step(mode).runAgentStep(input)).kind).toBe('replied');
      expect(await flags(userId, threadId)).toEqual([
        { role: 'agent', taint_complete: want },
        { role: 'user', taint_complete: true },
      ]);
    },
  );

  it.each(['off', 'shadow', 'enforce'])(
    'a wake that does not say its labels are complete stores false on both turns, in %s',
    async (mode) => {
      const { userId, agentId, threadId, taskId } = await user();
      const input = { ...base, userId, agentId, threadId, taskId };
      expect((await step(mode).runAgentStep(input)).kind).toBe('replied');
      expect(await flags(userId, threadId)).toEqual([
        { role: 'agent', taint_complete: false },
        { role: 'user', taint_complete: false },
      ]);
    },
  );
});
