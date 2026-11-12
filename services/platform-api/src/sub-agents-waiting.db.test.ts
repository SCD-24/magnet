import { createPool, withUserContext } from '@magnet/db';
import { ulid } from 'ulid';
import { afterAll, describe, expect, it } from 'vitest';
import { fetchWaitingTasks } from './sub-agents.js';

const USER_A = ulid();
const USER_B = ulid();
const databaseUrl = process.env.DATABASE_URL;
const pool = createPool(databaseUrl ?? 'postgres://unused@localhost/unused');
// Read as platform_api_reader, as the stream hub does in production; `pool` seeds as the migrator.
const readerPool = createPool(databaseUrl ?? 'postgres://unused@localhost/unused');
readerPool.on('connect', (c) => void c.query('SET ROLE platform_api_reader'));

afterAll(async () => {
  await pool.end();
  await readerPool.end();
});

const INSERT_SUB_AGENT = `INSERT INTO runtime.sub_agent
  (id, user_id, agent_id, parent_task_id, root_task_id, child_task_id, parent_sub_agent_id,
   depth, name, brief, tools_ceiling, status)
  VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'helper', 'b', '["files.read"]', 'running')`;

/** A runtime.sub_agent row of `userId`; returns its id. */
async function subAgent(
  userId: string,
  s: { parent: string; root: string; child: string; parentSubAgentId?: string },
): Promise<string> {
  const id = ulid();
  const nested = s.parentSubAgentId !== undefined;
  const row = [id, userId, ulid(), s.parent, s.root, s.child, s.parentSubAgentId ?? null];
  await withUserContext(pool, userId, (c) => c.query(INSERT_SUB_AGENT, [...row, nested ? 2 : 1]));
  return id;
}

describe.skipIf(databaseUrl === undefined)('fetchWaitingTasks (requires DATABASE_URL)', () => {
  it("names the spawning task once when it is the root of the sub-agent's tree", async () => {
    const [root, child] = [ulid(), ulid()];
    await subAgent(USER_A, { parent: root, root, child });
    expect(await fetchWaitingTasks(readerPool, USER_A, child)).toEqual([root]);
  });

  it('names the root first, then the spawning task, of a nested sub-agent', async () => {
    const [root, child, grandchild] = [ulid(), ulid(), ulid()];
    const first = await subAgent(USER_A, { parent: root, root, child });
    await subAgent(USER_A, { parent: child, root, child: grandchild, parentSubAgentId: first });
    expect(await fetchWaitingTasks(readerPool, USER_A, grandchild)).toEqual([root, child]);
  });

  it('finds nothing for a task that is not a sub-agent child, the waiting root included', async () => {
    const [root, child] = [ulid(), ulid()];
    await subAgent(USER_A, { parent: root, root, child });
    expect(await fetchWaitingTasks(readerPool, USER_A, root)).toEqual([]);
    expect(await fetchWaitingTasks(readerPool, USER_A, ulid())).toEqual([]);
  });

  it("finds nothing for another user's sub-agent child", async () => {
    const [root, child] = [ulid(), ulid()];
    await subAgent(USER_A, { parent: root, root, child });
    expect(await fetchWaitingTasks(readerPool, USER_B, child)).toEqual([]);
  });
});
