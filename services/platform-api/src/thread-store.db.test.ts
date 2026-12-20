import { migrate, withUserContext } from '@magnet/db';
import pg from 'pg';
import { monotonicFactory } from 'ulid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readState, writeState } from './thread-store.js';

const databaseUrl = process.env.DATABASE_URL;
const TIMEOUT_MS = 30_000;
const ulid = monotonicFactory();

describe.skipIf(databaseUrl === undefined)('thread state writes (requires DATABASE_URL)', () => {
  const admin = new pg.Pool({ connectionString: databaseUrl });
  const api = new pg.Pool({ connectionString: databaseUrl });
  api.on('connect', (c) => void c.query('SET ROLE platform_api_threads'));
  const [owner, squatter] = [ulid(), ulid()];
  const [ownerAgent, squatterAgent] = [ulid(), ulid()];

  beforeAll(async () => {
    await migrate(databaseUrl ?? '');
    for (const [user, agent] of [
      [owner, ownerAgent],
      [squatter, squatterAgent],
    ] as const) {
      await withUserContext(admin, user, async (c) => {
        await c.query('INSERT INTO registry."user" (id, username) VALUES ($1, $2)', [
          user,
          `ts-${user}`,
        ]);
        await c.query(
          `INSERT INTO registry.agent (id, owner_id, status) VALUES ($1, $2, 'active')`,
          [agent, user],
        );
      });
    }
  }, TIMEOUT_MS);

  afterAll(async () => {
    await Promise.all([admin.end(), api.end()]);
  });

  it(
    "lets the owner write and update a thread's state after another user wrote a row for its id",
    async () => {
      const thread = ulid();
      const squat = `INSERT INTO runtime.thread_state (thread_id, user_id, agent_id, title)
        VALUES ($1, $2, $3, 'squat')`;
      await withUserContext(admin, squatter, (c) =>
        c.query(squat, [thread, squatter, squatterAgent]),
      );
      const target = { threadId: thread, userId: owner, agentId: ownerAgent };
      const first = await withUserContext(api, owner, (c) =>
        writeState(c, target, { title: 'Mine', expected_version: 0 }),
      );
      expect(first).toMatchObject({ title: 'Mine', version: 1 });
      const second = await withUserContext(api, owner, (c) =>
        writeState(c, target, { archived: true, expected_version: 0 }),
      );
      expect(second).toBeNull();
      const archived = await withUserContext(api, owner, (c) =>
        writeState(c, target, { archived: true, expected_version: 1 }),
      );
      expect(archived).toMatchObject({ title: 'Mine', version: 2 });
      expect(archived?.archived_at).not.toBeNull();
      const theirs = await withUserContext(api, squatter, (c) => readState(c, squatter, thread));
      expect(theirs).toMatchObject({ title: 'squat', archived_at: null });
    },
    TIMEOUT_MS,
  );
});
