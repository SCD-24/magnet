import { withUserContext } from '@magnet/db';
import { createLogger } from '@magnet/service-kit';
import pg from 'pg';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { ulid } from 'ulid';
import { createRuntimeActivities } from './activities.js';
import { wakeAgent } from './agent-wake.js';
import { createTask } from './routing.js';
import { MissingActiveVersionError } from './routing-version.js';
import type { EventRow, RoutingDeps } from './routing.js';

const DATABASE_URL = process.env['DATABASE_URL'];
const TIMEOUT_MS = 30_000;
const ACTIVE_VERSION = 7;
const NEWER_ACTIVE_VERSION = 8;

/** A routed task is pinned to its owner's active definition version (#350): the Policy Guard blocks any proposal of a task without one. */
describe.skipIf(!DATABASE_URL)('routed tasks pin the agent definition version (postgres)', () => {
  const runtime = new pg.Pool({ connectionString: DATABASE_URL });
  runtime.on('connect', (c) => void c.query('SET ROLE runtime_service'));
  const userId = ulid();
  const agentId = ulid();
  const senderId = ulid();

  const deps = (): RoutingDeps => ({
    pool: runtime,
    agents: {
      getAgent: vi
        .fn()
        .mockResolvedValue({ id: agentId, definitionVersion: String(ACTIVE_VERSION) }),
      resolveHandle: vi.fn().mockResolvedValue({ id: agentId }),
      getDefaultAgent: vi.fn().mockResolvedValue({ id: agentId }),
    },
    temporal: { workflow: { start: vi.fn().mockResolvedValue({}) } },
    logger: createLogger('test', 'silent'),
    newId: ulid,
  });

  const rowOf = (): EventRow => ({ id: ulid(), user_id: userId, payload: {} });

  const versionOf = (eventId: string): Promise<number | null | undefined> =>
    withUserContext(runtime, userId, async (c) => {
      const res = await c.query<{ definition_version: number | null }>(
        'SELECT definition_version FROM runtime.task WHERE source_event_id = $1 AND owner_agent_id = $2',
        [eventId, agentId],
      );
      return res.rows[0]?.definition_version;
    });

  const taskIdOf = (eventId: string): Promise<string> =>
    withUserContext(runtime, userId, async (c) => {
      const res = await c.query<{ id: string }>(
        'SELECT id FROM runtime.task WHERE source_event_id = $1 AND owner_agent_id = $2',
        [eventId, agentId],
      );
      return res.rows[0]?.id ?? '';
    });

  afterAll(async () => {
    await runtime.end();
  });

  it(
    'a routed user task has definition_version = the agent active version',
    async () => {
      const row = rowOf();
      const payload = { threadId: ulid(), text: 'hi', mentions: [] };
      await createTask(deps(), row, payload, agentId);
      expect(await versionOf(row.id)).toBe(ACTIVE_VERSION);
    },
    TIMEOUT_MS,
  );

  it(
    'a task woken by a message or a mention has definition_version = the agent active version',
    async () => {
      for (const via of ['message', 'mention'] as const) {
        const row = rowOf();
        const threadId = ulid();
        const correlationId = ulid();
        await wakeAgent(deps(), {
          ...{ via, row, senderAgentId: senderId, recipientAgentId: agentId },
          senderTaskId: ulid(),
          ...{ hop: 1, correlationId, threadId, text: 'hello', taint: [] },
          wakeCap: {
            limit: 10,
            dropped: {
              ...{ reason: 'wake_limit', stage: 'delivery', userId, messageId: row.id },
              ...{ senderAgentId: senderId, recipientAgentId: agentId, correlationId },
              ...{ senderTaskId: ulid(), threadId, hop: 1, limit: 10 },
            },
          },
        });
        expect(await versionOf(row.id)).toBe(ACTIVE_VERSION);
      }
    },
    TIMEOUT_MS,
  );

  it(
    'a registry that reports no version creates no task (#678)',
    async () => {
      const row = rowOf();
      const bare = deps();
      bare.agents.getAgent = vi.fn().mockResolvedValue({ id: agentId });
      await expect(
        createTask(bare, row, { threadId: ulid(), text: 'hi', mentions: [] }, agentId),
      ).rejects.toBeInstanceOf(MissingActiveVersionError);
      expect(await versionOf(row.id)).toBeUndefined();
    },
    TIMEOUT_MS,
  );

  it(
    'buildContext loads the pinned version when the agent has since moved on',
    async () => {
      const row = rowOf();
      const threadId = ulid();
      await createTask(deps(), row, { threadId, text: 'hi', mentions: [] }, agentId);
      const taskId = await taskIdOf(row.id);
      const getAgent = vi
        .fn()
        .mockImplementation(({ definitionVersion }: { definitionVersion?: number }) =>
          Promise.resolve({
            ...{ instructions: 'i', modelClass: 'triage' },
            definitionVersion: String(definitionVersion ?? NEWER_ACTIVE_VERSION),
          }),
        );
      const memory = { buildContext: vi.fn().mockResolvedValue({ turns: [], memoryItems: [] }) };
      const acts = createRuntimeActivities({ pool: runtime, memory, agents: { getAgent } });
      const out = await acts.buildContext({ userId, agentId, threadId, taskId });
      expect(out.definitionVersion).toBe(String(ACTIVE_VERSION));
    },
    TIMEOUT_MS,
  );
});
