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

const INSERT_TASK = `INSERT INTO runtime.task
  (id, owner_agent_id, parent_task_id, status, user_id, mode, delegation_depth)
  VALUES ($1, $2, $3, 'running', $4, 'normal', $5)`;

/** A runtime.task row of `userId` made by delegate_task under `parent` (no sub_agent row). */
async function delegated(userId: string, id: string, parent: string | null): Promise<void> {
  const depth = parent === null ? 0 : 1;
  await withUserContext(pool, userId, (c) =>
    c.query(INSERT_TASK, [id, ulid(), parent, userId, depth]),
  );
}

describe.skipIf(databaseUrl === undefined)('fetchWaitingTasks (requires DATABASE_URL)', () => {
  it("names the spawning task once when it is the root of the sub-agent's tree", async () => {
    const [root, child] = [ulid(), ulid()];
    await subAgent(USER_A, { parent: root, root, child });
    expect(await fetchWaitingTasks(readerPool, USER_A, child)).toEqual([
      { taskId: root, kind: 'sub_agent' },
    ]);
  });

  it('names the root first, then the spawning task, of a nested sub-agent', async () => {
    const [root, child, grandchild] = [ulid(), ulid(), ulid()];
    const first = await subAgent(USER_A, { parent: root, root, child });
    await subAgent(USER_A, { parent: child, root, child: grandchild, parentSubAgentId: first });
    expect(await fetchWaitingTasks(readerPool, USER_A, grandchild)).toEqual([
      { taskId: root, kind: 'sub_agent' },
      { taskId: child, kind: 'sub_agent' },
    ]);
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

  it('names the parent task, then its own parents, of a delegate_task child', async () => {
    const [root, parent, child] = [ulid(), ulid(), ulid()];
    await delegated(USER_A, root, null);
    await delegated(USER_A, parent, root);
    await delegated(USER_A, child, parent);
    expect(await fetchWaitingTasks(readerPool, USER_A, child)).toEqual([
      { taskId: parent, kind: 'delegation' },
      { taskId: root, kind: 'delegation' },
    ]);
    expect(await fetchWaitingTasks(readerPool, USER_A, root)).toEqual([]);
  });

  it("finds nothing for another user's delegate_task child", async () => {
    const [parent, child] = [ulid(), ulid()];
    await delegated(USER_A, parent, null);
    await delegated(USER_A, child, parent);
    expect(await fetchWaitingTasks(readerPool, USER_B, child)).toEqual([]);
  });

  it('names a sub-agent child that also has a parent_task_id once each, in the same order', async () => {
    const [root, parent, child] = [ulid(), ulid(), ulid()];
    await delegated(USER_A, root, null);
    await delegated(USER_A, parent, root);
    await delegated(USER_A, child, parent);
    await subAgent(USER_A, { parent, root, child });
    expect(await fetchWaitingTasks(readerPool, USER_A, child)).toEqual([
      { taskId: root, kind: 'sub_agent' },
      { taskId: parent, kind: 'sub_agent' },
    ]);
  });

  it('keeps a delegation ancestor above a sub-agent root as a delegation, after the sub-agent ones', async () => {
    const [top, root, parent, child] = [ulid(), ulid(), ulid(), ulid()];
    await delegated(USER_A, top, null);
    await delegated(USER_A, root, top);
    await delegated(USER_A, parent, root);
    await delegated(USER_A, child, parent);
    await subAgent(USER_A, { parent, root, child });
    expect(await fetchWaitingTasks(readerPool, USER_A, child)).toEqual([
      { taskId: root, kind: 'sub_agent' },
      { taskId: parent, kind: 'sub_agent' },
      { taskId: top, kind: 'delegation' },
    ]);
  });

  it('ends a parent_task_id cycle without naming the task itself', async () => {
    const [a, b] = [ulid(), ulid()];
    await delegated(USER_A, a, b);
    await delegated(USER_A, b, a);
    expect(await fetchWaitingTasks(readerPool, USER_A, a)).toEqual([
      { taskId: b, kind: 'delegation' },
    ]);
  });

  it('follows at most 20 delegation hops of a longer chain', async () => {
    const ids = Array.from({ length: 25 }, () => ulid());
    for (const [i, id] of ids.entries()) await delegated(USER_A, id, ids[i + 1] ?? null);
    const found = await fetchWaitingTasks(readerPool, USER_A, ids[0] ?? '');
    expect(found.map((w) => w.taskId)).toEqual(ids.slice(1, 21));
    expect(found.every((w) => w.kind === 'delegation')).toBe(true);
  });
});
