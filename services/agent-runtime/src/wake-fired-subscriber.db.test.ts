import { withUserContext } from '@magnet/db';
import { createLogger } from '@magnet/service-kit';
import pg from 'pg';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { ulid } from 'ulid';
import type { ChannelTaskInput } from './delivery-types.js';
import { createTaskFromSeed } from './routing.js';
import type { EventRow, RoutingDeps } from './routing.js';
import { handleWakeFired } from './wake-fired-subscriber.js';

const DATABASE_URL = process.env['DATABASE_URL'];
const TIMEOUT_MS = 30_000;
const FIRED_AT = 1_800_000_000;
const PARENT_TAINT = ['web'];

describe.skipIf(!DATABASE_URL)('wake fired subscriber against postgres', () => {
  const runtime = new pg.Pool({ connectionString: DATABASE_URL });
  runtime.on('connect', (c) => void c.query('SET ROLE runtime_service'));
  const [userId, otherUserId, agentId, threadId] = [ulid(), ulid(), ulid(), ulid()];
  const start = vi.fn<(n: string, o: { args: [ChannelTaskInput] }) => Promise<void>>(() =>
    Promise.resolve(),
  );
  const deps = {
    pool: runtime,
    agents: { getAgent: vi.fn(() => Promise.resolve({ id: agentId, definitionVersion: '1' })) },
    temporal: { workflow: { start } },
    logger: createLogger('test', 'silent'),
    newId: ulid,
  } as unknown as RoutingDeps;

  type Stored = { id: string; requested_by: string; hop: number; inherited_taint: string[] };
  type Lineage = Stored & { run_id: string | null };
  const taskOf = (owner: string, eventId: string): Promise<Lineage | undefined> =>
    withUserContext(runtime, owner, async (c) => {
      const r = await c.query<Lineage>(
        'SELECT id, requested_by, hop, inherited_taint, run_id FROM runtime.task WHERE source_event_id = $1',
        [eventId],
      );
      return r.rows[0];
    });

  /** The registering task: a root task in `threadId` stored with PARENT_TAINT. */
  const registeringTask = async (): Promise<Lineage> => {
    const row: EventRow = { id: ulid(), user_id: userId, payload: {} };
    await createTaskFromSeed(deps, {
      ...{ row, agentId, goal: 'register', requestedBy: 'user', hop: 0, correlationId: null },
      run: { root: row.id },
      input: { threadId, mode: 'normal', userText: 'wait', taint: PARENT_TAINT },
    });
    const stored = await taskOf(userId, row.id);
    if (stored === undefined) throw new Error('registering task not stored');
    return stored;
  };

  const firedEvent = (taskId: string, owner: string): EventRow => ({
    id: ulid(),
    user_id: owner,
    payload: {
      ...{ wakeId: ulid(), vmId: ulid(), agentId, taskId, kind: 'timer', reason: 'condition' },
      ...{ firedAt: FIRED_AT, note: 'check the build' },
    },
  });

  afterAll(async () => {
    await runtime.end();
  });

  it(
    "creates one task per event in the registering thread, on the registering task's run and taint",
    async () => {
      const parent = await registeringTask();
      start.mockClear();
      const own = firedEvent(parent.id, userId);
      const foreign = firedEvent(parent.id, otherUserId);
      await handleWakeFired(deps, own);
      await handleWakeFired(deps, own);
      await handleWakeFired(deps, foreign);
      const child = await taskOf(userId, own.id);
      expect(child).toMatchObject({ requested_by: 'computer-runtime', hop: 0 });
      expect(child?.inherited_taint).toEqual(PARENT_TAINT);
      expect(child?.run_id).toBe(parent.run_id);
      expect(await taskOf(otherUserId, foreign.id)).toBeUndefined();
      const inputs = start.mock.calls.map((call) => call[1].args[0]);
      expect(inputs).toHaveLength(2);
      expect(inputs[0]).toMatchObject({ threadId, unattended: true, userId, taskId: child?.id });
    },
    TIMEOUT_MS,
  );
});
