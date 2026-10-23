import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrate } from './migrate.js';
import { deleteSharedFile, moveSharedFile, putSharedFile } from './shared-files.js';
import { withUserContext } from './with-user-context.js';
import { dbUrl, fixture, memoryStore, randomUlid } from './__fixtures__/db.js';

const SHA = 'a'.repeat(64);
const MAX_LOCK_POLLS = 2000;
const agentA = fixture('A1');

describe.skipIf(!dbUrl)('shared file objects and lock order (integration)', () => {
  let admin: pg.Pool;
  let userPool: pg.Pool;

  beforeAll(async () => {
    await migrate(dbUrl);
    admin = new pg.Pool({ connectionString: dbUrl, max: 2 });
    userPool = new pg.Pool({ connectionString: dbUrl, max: 2 });
    userPool.on('connect', (client) => {
      void client.query('SET ROLE platform_api_files');
    });
  });

  afterAll(async () => {
    await Promise.all([admin?.end(), userPool?.end()]);
  });

  describe('object discard', () => {
    const actor = { kind: 'user' } as const;
    const body = new Uint8Array(1);
    const ROW_SQL = `INSERT INTO computer.shared_file
      (id, user_id, path, object_key, size_bytes, sha256, updated_by)
      VALUES ($1, $2, $3, $4, 1, $5, 'test')`;
    const contentKey = (user: string): string => `shared/${user}/${agentA}/${'b'.repeat(64)}`;
    const uniqueKey = (user: string): string => `${user}/${randomUlid()}`;

    /** Rows at `paths` all pointing at `key`, whose object is in a fresh store. */
    async function seed(user: string, key: string, paths: string[]) {
      await withUserContext(admin, user, async (c) => {
        for (const path of paths) await c.query(ROW_SQL, [randomUlid(), user, path, key, SHA]);
      });
      const store = memoryStore();
      store.objects.set(key, body);
      return { pool: userPool, store };
    }

    const overwrite = (deps: Parameters<typeof putSharedFile>[0], user: string) =>
      putSharedFile(deps, { userId: user, path: 'a.txt', body, actor });
    const remove = (deps: Parameters<typeof putSharedFile>[0], user: string) =>
      deleteSharedFile(deps, { userId: user, path: 'a.txt', actor });

    it.each([
      ['overwrite', 'content-addressed', overwrite, contentKey],
      ['overwrite', 'unique', overwrite, uniqueKey],
      ['delete', 'content-addressed', remove, contentKey],
      ['delete', 'unique', remove, uniqueKey],
    ])('keeps the object on %s when another row uses the %s key', async (_op, _kind, op, key) => {
      const user = randomUlid();
      const shared = key(user);
      const deps = await seed(user, shared, ['a.txt', 'b.txt']);
      await op(deps, user);
      expect(deps.store.objects.has(shared)).toBe(true);
    });

    it.each([
      ['overwrite', overwrite],
      ['delete', remove],
    ])('discards a unique key only one row uses on %s', async (_op, op) => {
      const user = randomUlid();
      const key = uniqueKey(user);
      const deps = await seed(user, key, ['a.txt']);
      await op(deps, user);
      expect(deps.store.objects.has(key)).toBe(false);
    });

    it.each([
      ['overwrite', overwrite],
      ['delete', remove],
    ])('never discards a content-addressed key on %s', async (_op, op) => {
      const user = randomUlid();
      const key = contentKey(user);
      const deps = await seed(user, key, ['a.txt']);
      await op(deps, user);
      expect(deps.store.objects.has(key)).toBe(true);
    });
  });

  it.each([
    [
      'put',
      (deps: Parameters<typeof putSharedFile>[0], user: string) =>
        putSharedFile(deps, {
          userId: user,
          path: 'a.txt',
          body: new Uint8Array(1),
          actor: { kind: 'user' },
        }),
    ],
    [
      'move',
      (deps: Parameters<typeof putSharedFile>[0], user: string) =>
        moveSharedFile(deps, { userId: user, from: 'a.txt', to: 'b.txt', actor: { kind: 'user' } }),
    ],
    [
      'delete',
      (deps: Parameters<typeof putSharedFile>[0], user: string) =>
        deleteSharedFile(deps, { userId: user, path: 'a.txt', actor: { kind: 'user' } }),
    ],
  ])('%s takes the per-user lock before the row lock', async (_op, op) => {
    const user = randomUlid();
    const deps = { pool: userPool, store: memoryStore() };
    await putSharedFile(deps, {
      userId: user,
      path: 'a.txt',
      body: new Uint8Array(1),
      actor: { kind: 'user' },
    });
    const holder = new pg.Client({ connectionString: dbUrl });
    await holder.connect();
    try {
      await holder.query('BEGIN');
      await holder.query("SELECT set_config('app.user_id', $1, true)", [user]);
      await holder.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
        `shared_file_quota:${user}`,
      ]);
      const pending = op(deps, user);
      // Wait until the operation is queued behind the advisory lock (bounded: a hang fails).
      let queued = false;
      for (let attempt = 0; attempt < MAX_LOCK_POLLS && !queued; attempt += 1) {
        const waiting = await holder.query(
          `SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND NOT granted
             AND (classid::bigint << 32 | objid::bigint) = hashtextextended($1, 0)`,
          [`shared_file_quota:${user}`],
        );
        queued = Boolean(waiting.rowCount);
      }
      expect(queued).toBe(true);
      // The row is not locked yet: the runtime's lock order (user, then row) cannot deadlock.
      await holder.query(
        'SELECT id FROM computer.shared_file WHERE user_id = $1 AND path = $2 FOR UPDATE NOWAIT',
        [user, 'a.txt'],
      );
      await holder.query('ROLLBACK');
      await pending;
    } finally {
      await holder.query('ROLLBACK').catch(() => undefined);
      await holder.end();
    }
  });
});
