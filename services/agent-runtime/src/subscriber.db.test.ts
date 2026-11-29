import { withUserContext } from '@magnet/db';
import { createLogger } from '@magnet/service-kit';
import { WorkflowExecutionAlreadyStartedError } from '@temporalio/client';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { ulid } from 'ulid';
import { createSubscriber } from './subscriber.js';
import { scopeAgentsToTenant, scopePoolToTenant } from './tenant-agents-harness.js';

const DATABASE_URL = process.env['DATABASE_URL'];
const TIMEOUT_MS = 30_000;

describe.skipIf(!DATABASE_URL)('subscriber against postgres', () => {
  const admin = new pg.Pool({ connectionString: DATABASE_URL });
  const runtime = new pg.Pool({ connectionString: DATABASE_URL });
  runtime.on('connect', (c) => void c.query('SET ROLE runtime_service'));
  const userId = ulid();
  const agentId = ulid();
  const eventId = ulid();
  const cursorName = `test-${ulid()}`;

  beforeAll(async () => {
    const payload = JSON.stringify({ threadId: ulid(), text: 'hi', mentions: [] });
    await withUserContext(admin, userId, (c) =>
      c.query(
        `INSERT INTO event_log.event (id, agent_id, task_id, type, payload, occurred_at, user_id, source, trust)
         VALUES ($1, NULL, NULL, 'message.received', $2, now(), $3, 'web-app', 'user')`,
        [eventId, payload, userId],
      ),
    );
  }, TIMEOUT_MS);

  afterAll(async () => {
    await resetCursor();
    await runtime.end();
    await admin.end();
  });

  // runtime_service has no DELETE on the cursor table; the migrator role resets it.
  const resetCursor = async (): Promise<void> => {
    await admin.query('DELETE FROM runtime.subscription_cursor WHERE name = $1', [cursorName]);
  };

  const countTasks = (): Promise<number> =>
    withUserContext(runtime, userId, async (c) => {
      const r = await c.query('SELECT 1 FROM runtime.task WHERE source_event_id = $1', [eventId]);
      return r.rowCount ?? 0;
    });

  const runIdsOfTasks = (): Promise<(string | null)[]> =>
    withUserContext(runtime, userId, async (c) => {
      const r = await c.query<{ run_id: string | null }>(
        'SELECT run_id FROM runtime.task WHERE source_event_id = $1',
        [eventId],
      );
      return r.rows.map((row) => row.run_id);
    });

  const countCreated = (): Promise<number> =>
    withUserContext(runtime, userId, async (c) => {
      // runtime_service reads other tenants' events of the 8 runtime_subscriber_read types; scope.
      const r = await c.query(
        "SELECT 1 FROM event_log.event WHERE type = 'task.created' AND user_id = $1",
        [userId],
      );
      return r.rowCount ?? 0;
    });

  it(
    'routes once, skips its own replays, and a restarted subscriber reprocesses idempotently',
    async () => {
      const start = vi
        .fn()
        .mockResolvedValueOnce({})
        .mockRejectedValue(new WorkflowExecutionAlreadyStartedError('dup', 'wf', 'taskWorkflow'));
      const newSubscriber = () =>
        createSubscriber({
          pool: scopePoolToTenant(runtime, userId),
          listenClientFactory: () => Promise.reject(new Error('unused')),
          // Only this tenant's agents exist: foreign events of a fresh cursor are skipped (#192).
          agents: scopeAgentsToTenant(userId, {
            getAgent: vi.fn().mockResolvedValue({ id: agentId, definitionVersion: '1' }),
            resolveHandle: vi.fn().mockResolvedValue({ id: agentId }),
            getDefaultAgent: vi.fn().mockResolvedValue({ id: agentId }),
          }),
          temporal: { workflow: { start } },
          logger: createLogger('test', 'silent'),
          cursorName,
        });
      const sub = newSubscriber();
      await sub.drain();
      expect(await countTasks()).toBe(1);
      // The stored run is the user message's event id: event_log.event.id and runtime.task.run_id
      // are both public.ulid, so the insert would fail if an event id could not be a run id.
      expect(await runIdsOfTasks()).toEqual([eventId]);
      expect(await countCreated()).toBe(1);
      // A fresh cursor also routes other tests' leftover events; count only this tenant's starts.
      const ours = () =>
        start.mock.calls.filter(
          (call) => (call[1] as { args: [{ userId: string }] }).args[0].userId === userId,
        );
      // The same instance re-reads the event but already handled it: no workflow start.
      await resetCursor();
      await sub.drain();
      expect(ours()).toHaveLength(1);
      // A restart forgets what it handled: the event is handled again and stays idempotent, so
      // a task inserted before an interrupted workflow start is healed.
      await resetCursor();
      await newSubscriber().drain();
      expect(await countTasks()).toBe(1);
      expect(await countCreated()).toBe(1);
      expect(ours()).toHaveLength(2);
      const cursor = await runtime.query(
        'SELECT last_event_id FROM runtime.subscription_cursor WHERE name = $1',
        [cursorName],
      );
      // Other packages' DB tests append events concurrently (pnpm -r runs packages in
      // parallel), so the cursor may legitimately advance past ours; ULIDs sort by time.
      const lastEventId = String(cursor.rows[0]?.last_event_id ?? '');
      expect(lastEventId >= eventId).toBe(true);
    },
    TIMEOUT_MS,
  );
});
