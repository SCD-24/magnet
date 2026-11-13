import { withUserContext } from '@magnet/db';
import pg from 'pg';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { ulid } from 'ulid';
import { createRuntimeActivities } from './activities.js';

const DATABASE_URL = process.env['DATABASE_URL'];
const TIMEOUT_MS = 30_000;
/** What task-scheduler stamps on a routine task (services/task-scheduler/src/sync.ts). */
const UNPINNED = 0;
const ACTIVE_VERSION = 8;
const EARLIER_VERSION = 5;
const INSERT_TASK = `INSERT INTO runtime.task
  (id, owner_agent_id, goal, status, workflow_id, user_id, mode, delegation_depth, source_event_id, routine_id, definition_version)
  VALUES ($1, $2, 'g', 'queued', $6, $3, 'normal', 0, $1, $4, $5)`;

/** A routine task stamped 0 is pinned to the agent's active version when its first turn builds context. */
describe.skipIf(!DATABASE_URL)('routine tasks are pinned at task start (postgres)', () => {
  const runtime = new pg.Pool({ connectionString: DATABASE_URL });
  runtime.on('connect', (c) => void c.query('SET ROLE runtime_service'));
  const admin = new pg.Pool({ connectionString: DATABASE_URL });
  const userId = ulid();
  const agentId = ulid();

  /** A registry stub: the asked version, or the active one when none is asked. */
  const getAgent = () =>
    vi.fn(({ definitionVersion }: { definitionVersion?: number }) =>
      Promise.resolve({
        ...{ instructions: 'i', modelClass: 'triage' },
        definitionVersion: String(definitionVersion ?? ACTIVE_VERSION),
      }),
    );

  const insertTask = (routineId: string | null, version: number): Promise<string> => {
    const id = ulid();
    return withUserContext(runtime, userId, async (c) => {
      await c.query(INSERT_TASK, [id, agentId, userId, routineId, version, `task-${id}`]);
      return id;
    });
  };

  const versionOf = (taskId: string): Promise<number | null | undefined> =>
    withUserContext(runtime, userId, async (c) => {
      const sql = 'SELECT definition_version FROM runtime.task WHERE id = $1';
      const res = await c.query<{ definition_version: number | null }>(sql, [taskId]);
      return res.rows[0]?.definition_version;
    });

  const build = async (taskId: string, agents = { getAgent: getAgent() }) => {
    const memory = { buildContext: vi.fn().mockResolvedValue({ turns: [], memoryItems: [] }) };
    const acts = createRuntimeActivities({ pool: runtime, memory, agents });
    return acts.buildContext({ userId, agentId, threadId: ulid(), taskId });
  };

  afterAll(async () => {
    await admin.query('DELETE FROM runtime.task WHERE user_id = $1', [userId]);
    await admin.end();
    await runtime.end();
  });

  it(
    'a routine task stamped 0 is pinned to the active version, and the turn uses it',
    async () => {
      const taskId = await insertTask(ulid(), UNPINNED);
      const out = await build(taskId);
      expect(await versionOf(taskId)).toBe(ACTIVE_VERSION);
      expect(out.definitionVersion).toBe(String(ACTIVE_VERSION));
    },
    TIMEOUT_MS,
  );

  it(
    'an already-pinned routine task keeps its version',
    async () => {
      const taskId = await insertTask(ulid(), EARLIER_VERSION);
      const out = await build(taskId);
      expect(await versionOf(taskId)).toBe(EARLIER_VERSION);
      expect(out.definitionVersion).toBe(String(EARLIER_VERSION));
    },
    TIMEOUT_MS,
  );

  it(
    'a non-routine task stamped 0 is not pinned',
    async () => {
      const taskId = await insertTask(null, UNPINNED);
      await build(taskId);
      expect(await versionOf(taskId)).toBe(UNPINNED);
    },
    TIMEOUT_MS,
  );

  it(
    'a later start uses the version the first one pinned, even after the agent moved on',
    async () => {
      const taskId = await insertTask(ulid(), UNPINNED);
      await build(taskId);
      const moved = vi.fn(({ definitionVersion }: { definitionVersion?: number }) =>
        Promise.resolve({
          ...{ instructions: 'i', modelClass: 'triage' },
          definitionVersion: String(definitionVersion ?? ACTIVE_VERSION + 1),
        }),
      );
      const out = await build(taskId, { getAgent: moved });
      expect(await versionOf(taskId)).toBe(ACTIVE_VERSION);
      expect(out.definitionVersion).toBe(String(ACTIVE_VERSION));
    },
    TIMEOUT_MS,
  );

  it(
    'a start that loses the pin race uses the version the winner stored',
    async () => {
      const taskId = await insertTask(ulid(), UNPINNED);
      const racing = getAgent();
      // The winner pins the row while this start is still reading the active definition.
      racing.mockImplementationOnce(async () => {
        await withUserContext(runtime, userId, (c) =>
          c.query('UPDATE runtime.task SET definition_version = $2 WHERE id = $1', [
            ...[taskId, EARLIER_VERSION],
          ]),
        );
        return {
          instructions: 'i',
          modelClass: 'triage',
          definitionVersion: String(ACTIVE_VERSION),
        };
      });
      const out = await build(taskId, { getAgent: racing });
      expect(await versionOf(taskId)).toBe(EARLIER_VERSION);
      expect(out.definitionVersion).toBe(String(EARLIER_VERSION));
    },
    TIMEOUT_MS,
  );
});
