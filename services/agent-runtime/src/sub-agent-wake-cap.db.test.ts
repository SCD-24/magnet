import { withUserContext } from '@magnet/db';
import { DEFAULT_AGENT_MESSAGE_LIMITS } from '@magnet/runtime-contracts';
import { createLogger } from '@magnet/service-kit';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { ulid } from 'ulid';
import { createDelegatedTask, wakeAgent } from './agent-wake.js';
import type { RoutingDeps } from './routing.js';

const DATABASE_URL = process.env['DATABASE_URL'];
const TIMEOUT_MS = 30_000;
const { maxWakesPerCorrelation: CAP } = DEFAULT_AGENT_MESSAGE_LIMITS;
/** With the woken task itself, enough child tasks to fill the conversation's cap. */
const CHILDREN = CAP - 1;

describe.skipIf(!DATABASE_URL)('sub-agent child tasks and the wake cap against postgres', () => {
  const admin = new pg.Pool({ connectionString: DATABASE_URL });
  const runtime = new pg.Pool({ connectionString: DATABASE_URL });
  runtime.on('connect', (c) => void c.query('SET ROLE runtime_service'));
  const userId = ulid();
  const agentId = ulid();
  const teammateId = ulid();
  const deps: RoutingDeps = {
    pool: runtime,
    agents: {
      getAgent: vi.fn((r: { agentId: string }) =>
        Promise.resolve({ id: r.agentId, definitionVersion: '1' }),
      ),
      resolveHandle: vi.fn(),
      getDefaultAgent: vi.fn(),
    },
    temporal: { workflow: { start: vi.fn().mockResolvedValue({}) } },
    logger: createLogger('test', 'silent'),
    newId: ulid,
  };

  beforeAll(async () => {
    await withUserContext(admin, userId, async (c) => {
      await c.query('INSERT INTO registry."user" (id, username) VALUES ($1, $2)', [
        userId,
        `wakecap-${userId}`,
      ]);
      for (const id of [agentId, teammateId]) {
        await c.query(
          `INSERT INTO registry.agent (id, owner_id, status) VALUES ($1, $2, 'active')`,
          [id, userId],
        );
      }
    });
  }, TIMEOUT_MS);

  afterAll(async () => {
    await runtime.end();
    await admin.end();
  });

  /** The task the teammate's message woke: the first task of conversation `chain`. */
  const wokenTask = async (chain: string): Promise<string> => {
    const id = ulid();
    await withUserContext(runtime, userId, (c) =>
      c.query(
        `INSERT INTO runtime.task
           (id, owner_agent_id, goal, status, workflow_id, user_id, mode, delegation_depth,
            source_event_id, requested_by, hop, correlation_id)
         VALUES ($1, $2, 'Respond to a message from agent', 'running', $3, $4, 'normal', 0, $5, $6, 1, $7)`,
        [id, agentId, `task-${id}`, userId, ulid(), `agent:${teammateId}`, chain],
      ),
    );
    return id;
  };

  /** A child task of `parent` in its conversation, created as prepareDelegation and prepareSubAgent do. */
  const childTask = (c: pg.PoolClient, parent: string, chain: string, recipient: string) => {
    const requestId = ulid();
    return createDelegatedTask(c, deps, {
      ...{ row: { id: requestId, user_id: userId, payload: {} }, senderAgentId: agentId },
      ...{ recipientAgentId: recipient, parentTaskId: parent, delegationDepth: 1, hop: 1 },
      ...{ correlationId: chain, threadId: requestId, definitionVersion: 1 },
    });
  };

  /** Spawn a sub-agent of `parent`: its child task and sub_agent row, in one transaction. */
  const spawn = (parent: string, chain: string) =>
    withUserContext(runtime, userId, async (c) => {
      const child = await childTask(c, parent, chain, agentId);
      await c.query(
        `INSERT INTO runtime.sub_agent
           (id, user_id, agent_id, parent_task_id, root_task_id, child_task_id, depth, name,
            brief, tools_ceiling, status)
         VALUES ($1, $2, $3, $4, $4, $5, 1, 'researcher', 'do the work', '[]', 'running')`,
        [ulid(), userId, agentId, parent, child],
      );
    });

  const delegate = (parent: string, chain: string) =>
    withUserContext(runtime, userId, (c) => childTask(c, parent, chain, teammateId));

  /** The agent's reply back to its teammate; returns the reply's event id. */
  const replyToTeammate = async (senderTaskId: string, chain: string): Promise<string> => {
    const eventId = ulid();
    const who = { senderAgentId: agentId, recipientAgentId: teammateId, senderTaskId };
    await wakeAgent(deps, {
      ...{ via: 'message', row: { id: eventId, user_id: userId, payload: {} }, ...who },
      ...{ hop: 2, correlationId: chain, threadId: ulid(), text: 'here is my answer', taint: [] },
      wakeCap: {
        limit: CAP,
        dropped: {
          ...{ reason: 'wake_limit', stage: 'delivery', userId, ...who, correlationId: chain },
          ...{ hop: 2, limit: CAP, heldAgentIds: [teammateId] },
        },
      },
    });
    return eventId;
  };

  const wokenBy = (eventId: string): Promise<number> =>
    withUserContext(runtime, userId, async (c) => {
      const r = await c.query(
        'SELECT 1 FROM runtime.task WHERE source_event_id = $1 AND owner_agent_id = $2',
        [eventId, teammateId],
      );
      return r.rowCount ?? 0;
    });

  const wakeDrops = (chain: string): Promise<number> =>
    withUserContext(runtime, userId, async (c) => {
      const r = await c.query(
        `SELECT 1 FROM event_log.event
          WHERE type = 'agent.message.dropped' AND user_id = $1
            AND payload->>'correlationId' = $2 AND payload->>'reason' = 'wake_limit'`,
        [userId, chain],
      );
      return r.rowCount ?? 0;
    });

  it(
    'a task that spawned sub-agents up to the cap still wakes its teammate with its reply',
    async () => {
      const chain = ulid();
      const task = await wokenTask(chain);
      for (let i = 0; i < CHILDREN; i += 1) await spawn(task, chain);
      const reply = await replyToTeammate(task, chain);
      expect(await wokenBy(reply)).toBe(1);
      expect(await wakeDrops(chain)).toBe(0);
    },
    TIMEOUT_MS,
  );

  it(
    'delegated child tasks still count: at the cap the reply is dropped as wake_limit',
    async () => {
      const chain = ulid();
      const task = await wokenTask(chain);
      for (let i = 0; i < CHILDREN; i += 1) await delegate(task, chain);
      const reply = await replyToTeammate(task, chain);
      expect(await wokenBy(reply)).toBe(0);
      expect(await wakeDrops(chain)).toBe(1);
    },
    TIMEOUT_MS,
  );

  it(
    'woken tasks count as before next to sub-agent children',
    async () => {
      const chain = ulid();
      const task = await wokenTask(chain);
      await spawn(task, chain);
      // The woken task and CAP - 1 replies fill the cap; the sub-agent child is not one of them.
      for (let i = 0; i < CHILDREN; i += 1) {
        expect(await wokenBy(await replyToTeammate(task, chain))).toBe(1);
      }
      expect(await wokenBy(await replyToTeammate(task, chain))).toBe(0);
      expect(await wakeDrops(chain)).toBe(1);
    },
    TIMEOUT_MS,
  );
});
