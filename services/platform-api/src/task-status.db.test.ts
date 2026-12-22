import type { Client } from '@connectrpc/connect';
import { createPool, withUserContext } from '@magnet/db';
import type { Agents } from '@magnet/guard-proto';
import { createLogger, startHttpServer } from '@magnet/service-kit';
import type { HttpServer } from '@magnet/service-kit';
import type { PoolClient } from 'pg';
import { monotonicFactory } from 'ulid';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createRoutes } from './routes.js';
import { stubAgents, stubDirectory, stubVerifier } from './test-helpers.js';
import { resetStatusLimiter } from './task-status.js';

const HTTP_OK = 200;
const HTTP_NOT_FOUND = 404;
const databaseUrl = process.env.DATABASE_URL;
const newId = monotonicFactory();
const USER_A = newId();
const USER_B = newId();
const SECRET = 'secret tool input and model text';

type Ev = { type: string; taskId: string; payload: Record<string, unknown> };

async function insertTask(
  c: PoolClient,
  userId: string,
  task: { id: string; agent: string; status: string; requestedBy?: string; mode?: string },
): Promise<void> {
  await c.query(
    `INSERT INTO runtime.task (id, owner_agent_id, goal, status, workflow_id, user_id, mode,
       delegation_depth, requested_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, 0, $8)`,
    [
      task.id,
      task.agent,
      SECRET,
      task.status,
      `wf-${task.id}`,
      userId,
      task.mode ?? 'normal',
      task.requestedBy ?? 'user',
    ],
  );
}

async function insertEvent(c: PoolClient, userId: string, ev: Ev): Promise<void> {
  await c.query(
    `INSERT INTO event_log.event (id, task_id, type, payload, occurred_at, user_id, source, trust)
     VALUES ($1, $2, $3, $4, now(), $5, 'test', 'system')`,
    [newId(), ev.taskId, ev.type, JSON.stringify(ev.payload), userId],
  );
}

describe.skipIf(databaseUrl === undefined)(
  'GET /v1/tasks/:taskId/status (requires DATABASE_URL)',
  () => {
    const admin = createPool(databaseUrl ?? '');
    const reader = createPool(databaseUrl ?? '');
    reader.on('connect', (c) => void c.query('SET ROLE platform_api_reader'));
    let server: HttpServer;
    let base: string;

    const get = (task: string, user = 'a'): Promise<Response> =>
      fetch(`${base}/v1/tasks/${task}/status`, {
        headers: { authorization: `Bearer good-${user}` },
      });

    const created = (taskId: string, threadId: string): Ev => ({
      type: 'task.created',
      taskId,
      payload: { threadId },
    });
    const seed = (userId: string, task: Parameters<typeof insertTask>[2], events: Ev[]) =>
      withUserContext(admin, userId, async (c) => {
        await insertTask(c, userId, task);
        for (const ev of events) await insertEvent(c, userId, ev);
      });

    beforeAll(async () => {
      server = await startHttpServer({
        service: 'platform-api',
        port: 0,
        host: '127.0.0.1',
        logger: createLogger('test', 'silent'),
        handler: createRoutes({
          verifier: stubVerifier,
          userDirectory: stubDirectory({ a: USER_A, b: USER_B }, USER_A),
          agents: stubAgents(() => ({})) as Client<typeof Agents>,
          pool: reader,
          webOrigin: 'https://app.example',
        }),
      });
      base = `http://127.0.0.1:${server.port}`;
    });
    beforeEach(() => resetStatusLimiter());
    afterAll(async () => {
      await server.close();
      await reader.end();
      await admin.end();
    });

    it('describes a running task with a pending approval, from the real event log', async () => {
      const [task, thread, agent, r1, r2] = [newId(), newId(), newId(), newId(), newId()];
      const started = (requestId: string): Ev => ({
        type: 'tool.started',
        taskId: task,
        payload: { requestId, toolRef: 'shell@1:run', action: 'run', input: SECRET },
      });
      await seed(USER_A, { id: task, agent, status: 'running' }, [
        created(task, thread),
        started(r1),
        {
          type: 'tool.outcome',
          taskId: task,
          payload: { requestId: r1, status: 'ok', out: SECRET },
        },
        started(r2),
        { type: 'approval.requested', taskId: task, payload: { request_id: r2, approval_id: 'x' } },
      ]);
      const res = await get(task);
      expect(res.status).toBe(HTTP_OK);
      const text = await res.text();
      expect(text).not.toContain(SECRET);
      expect(JSON.parse(text)).toMatchObject({
        state: 'awaiting_approval',
        subject: { relation: 'own', visible: true },
        current: { toolRef: 'shell@1:run', action: 'run' },
        stepsDone: 1,
        stepsFailed: 0,
        approval: { toolRef: 'shell@1:run', action: 'run' },
      });
    });

    it('says awaiting_approval with the question while it is open, running once answered', async () => {
      const [task, thread, agent, qid] = [newId(), newId(), newId(), newId()];
      const expiresAt = new Date(Date.now() + 3_600_000).toISOString();
      const asked: Ev = {
        type: 'question.asked',
        taskId: task,
        payload: { id: qid, threadId: thread, agentId: agent, taskId: task, expiresAt },
      };
      await seed(USER_A, { id: task, agent, status: 'awaiting_approval' }, [
        created(task, thread),
        asked,
      ]);
      const open = await (await get(task)).json();
      expect(open).toMatchObject({ state: 'awaiting_approval', question: { expiresAt } });
      await withUserContext(admin, USER_A, (c) =>
        insertEvent(c, USER_A, {
          type: 'question.answered',
          taskId: task,
          payload: { id: qid, threadId: thread, agentId: agent, taskId: task, optionIds: ['a'] },
        }),
      );
      resetStatusLimiter();
      const done = (await (await get(task)).json()) as Record<string, unknown>;
      expect(done['state']).toBe('running');
      expect(done['question']).toBeUndefined();
    });

    it('describes the task ahead when the asked task is queued behind it', async () => {
      const [first, second, thread, agent, other] = [newId(), newId(), newId(), newId(), newId()];
      const request = newId();
      await seed(USER_A, { id: first, agent, status: 'running' }, [
        created(first, thread),
        {
          type: 'tool.started',
          taskId: first,
          payload: { requestId: request, toolRef: 'computer@1:click', action: 'click' },
        },
      ]);
      await seed(USER_A, { id: second, agent, status: 'queued' }, [created(second, thread)]);
      const third = newId();
      await seed(USER_A, { id: third, agent: other, status: 'queued' }, [created(third, newId())]);
      const body = (await (await get(second)).json()) as Record<string, unknown>;
      expect(body).toMatchObject({
        state: 'queued',
        subject: { relation: 'ahead', visible: true },
        current: { toolRef: 'computer@1:click', action: 'click' },
      });
      resetStatusLimiter();
      expect(await (await get(third)).json()).toMatchObject({ state: 'running' });
    });

    it('describes an earlier agent-woken task ahead and ignores proactive tasks', async () => {
      const [first, second, proactive, thread, agent] = [
        newId(),
        newId(),
        newId(),
        newId(),
        newId(),
      ];
      await seed(USER_A, { id: first, agent, status: 'running', requestedBy: `agent:${newId()}` }, [
        created(first, thread),
      ]);
      await seed(USER_A, { id: second, agent, status: 'queued' }, [created(second, thread)]);
      await seed(USER_A, { id: proactive, agent, status: 'queued', mode: 'proactive' }, [
        created(proactive, thread),
      ]);
      expect(await (await get(second)).json()).toMatchObject({
        state: 'queued',
        subject: { relation: 'ahead', visible: true },
      });
      resetStatusLimiter();
      expect(await (await get(proactive)).json()).toMatchObject({
        state: 'running',
        subject: { relation: 'own', visible: true },
      });
    });

    it('says finished once the task has ended', async () => {
      const [task, thread, agent] = [newId(), newId(), newId()];
      await seed(USER_A, { id: task, agent, status: 'completed' }, [
        created(task, thread),
        { type: 'task.completed', taskId: task, payload: {} },
      ]);
      expect(await (await get(task)).json()).toMatchObject({ state: 'finished', subject: null });
    });

    it('is a 404 for another user’s task, by row-level security', async () => {
      const [task, thread, agent] = [newId(), newId(), newId()];
      await seed(USER_B, { id: task, agent, status: 'running' }, [created(task, thread)]);
      expect((await get(task, 'b')).status).toBe(HTTP_OK);
      resetStatusLimiter();
      expect((await get(task, 'a')).status).toBe(HTTP_NOT_FOUND);
    });

    it('does not describe another user’s task ahead in the same thread and agent', async () => {
      const [first, second, thread, agent] = [newId(), newId(), newId(), newId()];
      await seed(USER_B, { id: first, agent, status: 'running' }, [created(first, thread)]);
      await seed(USER_A, { id: second, agent, status: 'queued' }, [created(second, thread)]);
      expect(await (await get(second)).json()).toMatchObject({
        state: 'running',
        subject: { relation: 'own' },
      });
    });
  },
);
