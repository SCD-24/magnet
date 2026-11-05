import { withUserContext } from '@magnet/db';
import { createLogger } from '@magnet/service-kit';
import pg from 'pg';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { ulid } from 'ulid';
import { wakeAgent } from './agent-wake.js';
import { createTask, insertDelegatedTask } from './routing.js';
import type { AgentWake } from './agent-wake.js';
import type { EventRow, RoutingDeps } from './routing.js';

const DATABASE_URL = process.env['DATABASE_URL'];
const TIMEOUT_MS = 30_000;

/** A woken task records its inherited taint once at insert (#378); the Guard reads it from runtime.task. */
describe.skipIf(!DATABASE_URL)('runtime.task.inherited_taint (postgres)', () => {
  const runtime = new pg.Pool({ connectionString: DATABASE_URL });
  runtime.on('connect', (c) => void c.query('SET ROLE runtime_service'));
  const userId = ulid();
  const agentId = ulid();
  const senderId = ulid();

  const deps: RoutingDeps = {
    pool: runtime,
    agents: {
      getAgent: vi.fn().mockResolvedValue({ id: agentId, definitionVersion: '1' }),
      resolveHandle: vi.fn().mockResolvedValue({ id: agentId }),
      getDefaultAgent: vi.fn().mockResolvedValue({ id: agentId }),
    },
    temporal: { workflow: { start: vi.fn().mockResolvedValue({}) } },
    logger: createLogger('test', 'silent'),
    newId: ulid,
  };

  const rowOf = (): EventRow => ({ id: ulid(), user_id: userId, payload: {} });

  const wakeOf = (row: EventRow, taint: string[]): AgentWake => {
    const correlationId = ulid();
    const threadId = ulid();
    return {
      ...{ via: 'message', row, senderAgentId: senderId, recipientAgentId: agentId },
      ...{ senderTaskId: ulid(), hop: 1, correlationId, threadId, text: 'hello', taint },
      wakeCap: {
        limit: 10,
        dropped: {
          ...{ reason: 'wake_limit', stage: 'delivery', userId, messageId: row.id },
          ...{ senderAgentId: senderId, recipientAgentId: agentId, correlationId },
          ...{ senderTaskId: ulid(), threadId, hop: 1, limit: 10 },
        },
      },
    };
  };

  const taintOf = (eventId: string): Promise<string[] | undefined> =>
    withUserContext(runtime, userId, async (c) => {
      const res = await c.query<{ inherited_taint: string[] }>(
        'SELECT inherited_taint FROM runtime.task WHERE source_event_id = $1 AND owner_agent_id = $2',
        [eventId, agentId],
      );
      return res.rows[0]?.inherited_taint;
    });

  afterAll(async () => {
    await runtime.end();
  });

  it(
    'a woken task stores the wake taint, and a replayed insert leaves the labels unchanged',
    async () => {
      const row = rowOf();
      await wakeAgent(deps, wakeOf(row, ['web', 'email']));
      expect(await taintOf(row.id)).toEqual(['web', 'email']);
      await wakeAgent(deps, wakeOf(row, ['other']));
      expect(await taintOf(row.id)).toEqual(['web', 'email']);
    },
    TIMEOUT_MS,
  );

  it(
    'user-created and delegated tasks have an empty array',
    async () => {
      const row = rowOf();
      await createTask(deps, row, { threadId: ulid(), text: 'hi', mentions: [] }, agentId);
      expect(await taintOf(row.id)).toEqual([]);

      const parentTaskId = await withUserContext(runtime, userId, async (c) => {
        const res = await c.query<{ id: string }>(
          'SELECT id FROM runtime.task WHERE source_event_id = $1 AND owner_agent_id = $2',
          [row.id, agentId],
        );
        return res.rows[0]?.id ?? '';
      });
      const child = rowOf();
      await withUserContext(runtime, userId, (c) =>
        insertDelegatedTask(c, deps, {
          ...{ row: child, agentId, goal: 'delegated', requestedBy: `agent:${senderId}` },
          ...{ hop: 1, correlationId: ulid(), parentTaskId, delegationDepth: 1 },
          definitionVersion: 1,
          input: { threadId: ulid() },
        }),
      );
      expect(await taintOf(child.id)).toEqual([]);
    },
    TIMEOUT_MS,
  );
});
