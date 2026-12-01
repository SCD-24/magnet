import { withUserContext } from '@magnet/db';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ulid } from 'ulid';
import { isThreadArchived } from './thread-archived.js';

const DATABASE_URL = process.env['DATABASE_URL'];
const TIMEOUT_MS = 30_000;

/**
 * #1214 R1: an archived room counts as archived, so wake, keep-awake and restored-programs paths
 * start no task in it. Read as runtime_service under row-level security, as in production.
 */
describe.skipIf(!DATABASE_URL)('isThreadArchived (postgres)', () => {
  const admin = new pg.Pool({ connectionString: DATABASE_URL });
  const runtime = new pg.Pool({ connectionString: DATABASE_URL });
  runtime.on('connect', (c) => void c.query('SET ROLE runtime_service'));
  const userId = ulid();
  const otherUserId = ulid();

  beforeAll(async () => {
    for (const [id, name] of [
      [userId, 'tha'],
      [otherUserId, 'thb'],
    ] as const) {
      await withUserContext(admin, id, (c) =>
        c.query('INSERT INTO registry."user" (id, username) VALUES ($1, $2)', [
          id,
          `${name}-${id}`,
        ]),
      );
    }
  }, TIMEOUT_MS);

  afterAll(async () => {
    await runtime.end();
    await admin.end();
  });

  const seedRoom = (owner: string, archived: boolean): Promise<string> => {
    const id = ulid();
    return withUserContext(admin, owner, async (c) => {
      await c.query('INSERT INTO runtime.room (id, user_id, title) VALUES ($1, $2, $3)', [
        id,
        owner,
        'Team',
      ]);
      if (archived)
        await c.query('UPDATE runtime.room SET archived_at = now() WHERE id = $1', [id]);
      return id;
    });
  };

  const seedThreadState = (owner: string, archived: boolean): Promise<string> => {
    const id = ulid();
    return withUserContext(admin, owner, async (c) => {
      await c.query(
        `INSERT INTO runtime.thread_state (thread_id, user_id, archived_at)
         VALUES ($1, $2, ${archived ? 'now()' : 'NULL'})`,
        [id, owner],
      );
      return id;
    });
  };

  it(
    'is true for an archived room, which has no thread_state row',
    async () => {
      const room = await seedRoom(userId, true);
      expect(await isThreadArchived(runtime, userId, room)).toBe(true);
    },
    TIMEOUT_MS,
  );

  it(
    'is false for a room that is not archived, and for a thread that is unknown',
    async () => {
      const room = await seedRoom(userId, false);
      expect(await isThreadArchived(runtime, userId, room)).toBe(false);
      expect(await isThreadArchived(runtime, userId, ulid())).toBe(false);
    },
    TIMEOUT_MS,
  );

  it(
    "is false for another tenant's archived room (row-level security hides it)",
    async () => {
      const room = await seedRoom(otherUserId, true);
      expect(await isThreadArchived(runtime, userId, room)).toBe(false);
      expect(await isThreadArchived(runtime, otherUserId, room)).toBe(true);
    },
    TIMEOUT_MS,
  );

  it(
    'still reads a 1:1 thread from its state row',
    async () => {
      const archived = await seedThreadState(userId, true);
      const active = await seedThreadState(userId, false);
      expect(await isThreadArchived(runtime, userId, archived)).toBe(true);
      expect(await isThreadArchived(runtime, userId, active)).toBe(false);
    },
    TIMEOUT_MS,
  );
});
