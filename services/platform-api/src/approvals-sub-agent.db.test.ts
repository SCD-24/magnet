import { createPool, withUserContext } from '@magnet/db';
import { ulid } from 'ulid';
import { afterAll, describe, expect, it } from 'vitest';
import { useApprovalsServer } from './approvals-harness.js';

const USER_A = ulid();
const USER_B = ulid();
const hasDb = Boolean(process.env.DATABASE_URL);
const pool = createPool(process.env.DATABASE_URL ?? '');
const { get } = useApprovalsServer(pool, { a: USER_A, b: USER_B });

afterAll(async () => {
  if (hasDb) await pool.end();
});

const INSERT_CREATED = `INSERT INTO event_log.event
  (id, type, payload, occurred_at, user_id, task_id, source, trust)
  VALUES ($1, 'task.created', $2, now(), $3, $4, 'agent-runtime', 'system')`;

const INSERT_APPROVAL = `INSERT INTO policy.approval
  (id, task_id, agent_id, action, status, expires_at, user_id, action_hash, risk_class,
   sub_agent_id)
  VALUES ($1, $2, $3, '{"tool_ref":"t"}', 'pending', now() + interval '1 hour', $4, '\\x0a0b',
    'write', $5)`;

const INSERT_SUB_AGENT = `INSERT INTO runtime.sub_agent
  (id, user_id, agent_id, parent_task_id, root_task_id, child_task_id, parent_sub_agent_id,
   depth, name, brief, tools_ceiling, status)
  VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'b', '["files.read"]', 'running')`;

/** A task whose task.created event names the thread it runs in; returns the task id. */
async function task(userId: string, threadId: string): Promise<string> {
  const taskId = ulid();
  await withUserContext(pool, userId, (c) =>
    c.query(INSERT_CREATED, [ulid(), JSON.stringify({ threadId }), userId, taskId]),
  );
  return taskId;
}

/** A pending approval of a task, optionally stamped with the sub-agent that asked. */
async function approval(userId: string, taskId: string, subAgentId?: string): Promise<string> {
  const id = ulid();
  await withUserContext(pool, userId, (c) =>
    c.query(INSERT_APPROVAL, [id, taskId, ulid(), userId, subAgentId ?? null]),
  );
  return id;
}

/** Where a sub-agent hangs in its tree; a nested one names its parent sub-agent. */
interface Spawn {
  parent: string;
  root: string;
  child: string;
  parentSubAgentId?: string;
}

/** A runtime.sub_agent row owned by `userId`; depth follows from having a parent sub-agent. */
async function subAgent(userId: string, name: string, s: Spawn): Promise<string> {
  const id = ulid();
  const nested = s.parentSubAgentId !== undefined;
  const row = [id, userId, ulid(), s.parent, s.root, s.child];
  await withUserContext(pool, userId, (c) =>
    c.query(INSERT_SUB_AGENT, [...row, s.parentSubAgentId ?? null, nested ? 2 : 1, name]),
  );
  return id;
}

type Listed = { id: string; threadId: string | null; sub_agent: { name: string } | null };

async function list(query: string, user = 'a'): Promise<Listed[]> {
  const res = await get(`/v1/approvals?${query}`, user);
  expect(res.status).toBe(200);
  return ((await res.json()) as { approvals: Listed[] }).approvals;
}

const inThread = (threadId: string, user?: string): Promise<Listed[]> =>
  list(`threadId=${threadId}`, user);

/** A root task in the user's chat thread and one sub-agent child on its own private thread. */
async function spawnChild(userId: string): Promise<{
  chat: string;
  privateThread: string;
  root: string;
  child: string;
  subAgentId: string;
}> {
  const chat = ulid();
  const privateThread = ulid();
  const root = await task(userId, chat);
  const child = await task(userId, privateThread);
  const subAgentId = await subAgent(userId, 'scout', { parent: root, root, child });
  return { chat, privateThread, root, child, subAgentId };
}

describe.skipIf(!hasDb)('GET /v1/approvals for sub-agents (requires DATABASE_URL)', () => {
  it("lists a sub-agent's approval in its root task's thread, not the private one", async () => {
    const s = await spawnChild(USER_A);
    const id = await approval(USER_A, s.child, s.subAgentId);
    const listed = await inThread(s.chat);
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({
      id,
      threadId: s.chat,
      taskId: s.child,
      sub_agent: { id: s.subAgentId, name: 'scout' },
    });
    expect(await inThread(s.privateThread)).toEqual([]);
    expect(await inThread(ulid())).toEqual([]);
  });

  it('reports the root thread on the unfiltered listing the deep link reads', async () => {
    const s = await spawnChild(USER_A);
    const id = await approval(USER_A, s.child, s.subAgentId);
    const hit = (await list('limit=200')).find((a) => a.id === id);
    expect(hit?.threadId).toBe(s.chat);
  });

  it('resolves a nested sub-agent (depth 2) to the same root thread', async () => {
    const s = await spawnChild(USER_A);
    const grandchild = await task(USER_A, ulid());
    const nested = await subAgent(USER_A, 'digger', {
      parent: s.child,
      root: s.root,
      child: grandchild,
      parentSubAgentId: s.subAgentId,
    });
    const id = await approval(USER_A, grandchild, nested);
    const listed = await inThread(s.chat);
    expect(listed.map((a) => [a.id, a.threadId, a.sub_agent?.name])).toEqual([
      [id, s.chat, 'digger'],
    ]);
  });

  it("keeps an ordinary task's approval in its own thread beside a sub-agent's", async () => {
    const s = await spawnChild(USER_A);
    const own = await approval(USER_A, s.root);
    const fromChild = await approval(USER_A, s.child, s.subAgentId);
    const listed = await inThread(s.chat);
    expect(listed.map((a) => [a.id, a.threadId, a.sub_agent === null])).toEqual([
      [own, s.chat, true],
      [fromChild, s.chat, false],
    ]);
  });

  it("never lets another user's sub_agent row move or reveal an approval", async () => {
    const mine = ulid();
    const theirs = ulid();
    const myTask = await task(USER_A, mine);
    const id = await approval(USER_A, myTask);
    const theirRoot = await task(USER_B, theirs);
    await subAgent(USER_B, 'intruder', { parent: theirRoot, root: theirRoot, child: myTask });
    expect((await inThread(mine)).map((a) => a.id)).toEqual([id]);
    expect(await inThread(theirs)).toEqual([]);
    expect(await inThread(theirs, 'b')).toEqual([]);
    expect(await inThread(mine, 'b')).toEqual([]);
  });

  it("hides a sub-agent's approval from another user listing the root thread", async () => {
    const s = await spawnChild(USER_A);
    await approval(USER_A, s.child, s.subAgentId);
    expect(await inThread(s.chat, 'b')).toEqual([]);
    expect(await inThread(s.privateThread, 'b')).toEqual([]);
  });
});
