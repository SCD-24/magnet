import type { IncomingMessage, ServerResponse } from 'node:http';
import type { SubAgentsResponse } from '@magnet/api-contract';
import { createPool, withUserContext } from '@magnet/db';
import { ulid } from 'ulid';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { listThreadEvents } from './events.js';
import { dispatchSubAgents } from './sub-agents.js';

const USER_A = ulid();
const USER_B = ulid();
const PAGE = 50;
const HTTP_OK = 200;
const HTTP_NOT_FOUND = 404;
const databaseUrl = process.env.DATABASE_URL;
const pool = createPool(databaseUrl ?? 'postgres://unused@localhost/unused');
// Read as platform_api_reader, as the API does in production; `pool` seeds as the migrator.
const readerPool = createPool(databaseUrl ?? 'postgres://unused@localhost/unused');
readerPool.on('connect', (c) => void c.query('SET ROLE platform_api_reader'));

afterAll(async () => {
  await pool.end();
  await readerPool.end();
});

const INSERT_EVENT = `INSERT INTO event_log.event
  (id, type, payload, occurred_at, user_id, task_id, source, trust)
  VALUES ($1, $2, $3, now(), $4, $5, 'agent-runtime', 'system')`;

const INSERT_TASK = `INSERT INTO runtime.task
  (id, owner_agent_id, status, user_id, mode, delegation_depth)
  VALUES ($1, $2, 'running', $3, 'normal', 0)`;

const INSERT_SUB_AGENT = `INSERT INTO runtime.sub_agent
  (id, user_id, agent_id, parent_task_id, root_task_id, child_task_id, parent_sub_agent_id,
   depth, name, brief, tools_ceiling, skills, status, created_at)
  VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'the private brief',
    '[{"tool_id":"files","actions":["read"]}]', '["pdf"]', 'running', $10)`;

/** One event of a task in a thread, with the event's task id set or only in its payload. */
async function event(
  userId: string,
  type: string,
  e: { threadId: string; taskId: string; column?: boolean },
): Promise<string> {
  const id = ulid();
  const payload = JSON.stringify({ threadId: e.threadId, taskId: e.taskId });
  const column = e.column === false ? null : e.taskId;
  await withUserContext(pool, userId, (c) =>
    c.query(INSERT_EVENT, [id, type, payload, userId, column]),
  );
  return id;
}

/** A running task of `userId` with its task.created event in `threadId`; returns the task id. */
async function task(userId: string, threadId: string): Promise<string> {
  const taskId = ulid();
  await withUserContext(pool, userId, (c) => c.query(INSERT_TASK, [taskId, ulid(), userId]));
  await event(userId, 'task.created', { threadId, taskId });
  return taskId;
}

/** Where a sub-agent hangs in its tree; a nested one names its parent sub-agent. */
interface Spawn {
  parent: string;
  root: string;
  parentSubAgentId?: string;
  name?: string;
  createdAt?: string;
  id?: string;
}

/** A runtime.sub_agent row of `userId`, shaped as the runtime writes it; returns id and child. */
async function subAgent(userId: string, s: Spawn): Promise<{ id: string; child: string }> {
  const [id, child] = [s.id ?? ulid(), ulid()];
  const nested = s.parentSubAgentId !== undefined;
  const row = [id, userId, ulid(), s.parent, s.root, child, s.parentSubAgentId ?? null];
  const rest = [nested ? 2 : 1, s.name ?? 'helper', s.createdAt ?? new Date().toISOString()];
  await withUserContext(pool, userId, (c) => c.query(INSERT_SUB_AGENT, [...row, ...rest]));
  return { id, child };
}

/** The sub-agent count each of the thread's events carries, by event type, as the reader role. */
async function counts(userId: string, threadId: string): Promise<[string, number | undefined][]> {
  const items = await listThreadEvents(readerPool, userId, threadId, null, PAGE);
  return items.map((i) => [i.type, 'sub_agents' in i ? i.sub_agents : undefined]);
}

async function list(userId: string, taskId: string): Promise<{ status: number; body: unknown }> {
  const res = { writeHead: vi.fn(), end: vi.fn(), setHeader: vi.fn() };
  const req = { method: 'GET' } as IncomingMessage;
  const path = `/v1/tasks/${taskId}/sub-agents`;
  await dispatchSubAgents(
    { pool: readerPool },
    userId,
    req,
    path,
    res as unknown as ServerResponse,
  );
  const raw = String(res.end.mock.calls[0]?.[0]);
  return { status: Number(res.writeHead.mock.calls[0]?.[0]), body: JSON.parse(raw) };
}

describe.skipIf(databaseUrl === undefined)('sub-agent signal (requires DATABASE_URL)', () => {
  it("counts a task's whole tree on the events that open and close it, in the thread query", async () => {
    const thread = ulid();
    const root = await task(USER_A, thread);
    const first = await subAgent(USER_A, { parent: root, root });
    await subAgent(USER_A, { parent: first.child, root, parentSubAgentId: first.id });
    await event(USER_A, 'task.feedback', { threadId: thread, taskId: root });
    // The count also resolves the task from the payload when the event's task_id column is empty.
    await event(USER_A, 'agent.reply', { threadId: thread, taskId: root, column: false });
    await event(USER_A, 'task.completed', { threadId: thread, taskId: root });
    expect(await counts(USER_A, thread)).toEqual([
      ['task.created', 2],
      ['task.feedback', undefined],
      ['agent.reply', 2],
      ['task.completed', 2],
    ]);
  });

  it('carries no count for a task that never spawned', async () => {
    const thread = ulid();
    await task(USER_A, thread);
    expect(await counts(USER_A, thread)).toEqual([['task.created', undefined]]);
  });

  it("never counts another user's sub-agent rows, even ones naming this user's task", async () => {
    const thread = ulid();
    const root = await task(USER_A, thread);
    await subAgent(USER_B, { parent: root, root });
    expect(await counts(USER_A, thread)).toEqual([['task.created', undefined]]);
    expect(await counts(USER_B, thread)).toEqual([]);
    expect((await list(USER_A, root)).body).toEqual({ sub_agents: [] });
    expect((await list(USER_B, root)).status).toBe(HTTP_NOT_FOUND);
  });

  it('lists oldest first, ties by id, without the brief', async () => {
    const root = await task(USER_A, ulid());
    const [low, high] = [ulid(), ulid()].sort();
    const at = '2030-01-01T00:00:01.000Z';
    await subAgent(USER_A, { parent: root, root, name: 'late', createdAt: at, id: low });
    await subAgent(USER_A, { parent: root, root, name: 'tie-high', id: high, createdAt: at });
    const early = '2030-01-01T00:00:00.000Z';
    await subAgent(USER_A, { parent: root, root, name: 'early', createdAt: early });
    const res = await list(USER_A, root);
    expect(res.status).toBe(HTTP_OK);
    const body = res.body as SubAgentsResponse;
    expect(body.sub_agents.map((s) => s.name)).toEqual(['early', 'late', 'tie-high']);
    expect(body.sub_agents[0]?.tools).toEqual([{ tool_id: 'files', actions: ['read'] }]);
    expect(JSON.stringify(body)).not.toContain('the private brief');
  });
});
