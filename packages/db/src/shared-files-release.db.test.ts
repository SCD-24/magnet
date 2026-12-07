import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrate } from './migrate.js';
import { deleteSharedFile, putSharedFile } from './shared-files.js';
import { SHA, agentA, poolAs } from './shared-files.db.fixtures.js';
import { withUserContext } from './with-user-context.js';
import { dbUrl, memoryStore, randomUlid } from './__fixtures__/db.js';

describe.skipIf(!dbUrl)('shared files operations (integration)', () => {
  let admin: pg.Pool;
  let userPool: pg.Pool;

  beforeAll(async () => {
    await migrate(dbUrl);
    admin = new pg.Pool({ connectionString: dbUrl, max: 2 });
    userPool = poolAs('platform_api_files');
  });

  afterAll(async () => {
    await Promise.all([admin?.end(), userPool?.end()]);
  });

  // #1430 step 2: overwrite and delete release the old key, in the same transaction.
  it('records a release row for the key an overwrite or a delete drops', async () => {
    const user = randomUlid();
    const deps = { pool: userPool, store: memoryStore() };
    const actor = { kind: 'user' } as const;
    const body = new Uint8Array(1);
    const releasesOf = (): Promise<
      { object_key: string; released_at: Date; delete_after: Date }[]
    > =>
      withUserContext(admin, user, async (c) => {
        const res = await c.query<{ object_key: string; released_at: Date; delete_after: Date }>(
          'SELECT object_key, released_at, delete_after FROM computer.shared_object_release WHERE user_id = $1',
          [user],
        );
        return res.rows;
      });

    const first = await putSharedFile(deps, { userId: user, path: 'r.txt', body, actor });
    expect(await releasesOf()).toEqual([]);
    const second = await putSharedFile(deps, { userId: user, path: 'r.txt', body, actor });
    const afterOverwrite = await releasesOf();
    expect(afterOverwrite.map((r) => r.object_key)).toEqual([first.objectKey]);
    // The retention window (migration 0306) is the database's 7 days, set by the column default.
    const [released] = afterOverwrite;
    const window = released!.delete_after.getTime() - released!.released_at.getTime();
    expect(Math.abs(window - 7 * 24 * 60 * 60 * 1000)).toBeLessThan(1000);
    await deleteSharedFile(deps, { userId: user, path: 'r.txt', actor });
    expect((await releasesOf()).map((r) => r.object_key).sort()).toEqual(
      [first.objectKey, second.objectKey].sort(),
    );
    // A refused delete releases nothing.
    await expect(
      deleteSharedFile(deps, { userId: user, path: 'r.txt', actor }),
    ).rejects.toMatchObject({ name: 'SharedFileNotFoundError' });
    expect(await releasesOf()).toHaveLength(2);
  });

  // #1430 R10, the web writer. A key a VM sync made (`shared/<user>/<agent>/<sha256>`) is never
  // discarded inline, so only its release row, and the sweep's window, bring it back.
  describe('a content-addressed key and a failing store (#1430 R10)', () => {
    const actor = { kind: 'user' } as const;
    const body = new Uint8Array(1);
    const releaseWindow = (
      user: string,
      key: string,
    ): Promise<{ rows: number; sevenDays: boolean | null }> =>
      withUserContext(admin, user, async (c) => {
        const res = await c.query<{ seven_days: boolean }>(
          `SELECT abs(extract(epoch FROM delete_after - released_at) - 7 * 86400) < 1 AS seven_days
             FROM computer.shared_object_release WHERE user_id = $1 AND object_key = $2`,
          [user, key],
        );
        return { rows: res.rowCount ?? 0, sevenDays: res.rows[0]?.seven_days ?? null };
      });
    /** A file row as VM sync writes it: its object is content-addressed. */
    const vmFile = (user: string, path: string): Promise<string> => {
      const key = `shared/${user}/${agentA}/${SHA}`;
      return withUserContext(userPool, user, async (c) => {
        await c.query(
          `INSERT INTO computer.shared_file
             (id, user_id, path, object_key, size_bytes, sha256, updated_by)
             VALUES ($1, $2, $3, $4, 1, $5, 'test')`,
          [randomUlid(), user, path, key, SHA],
        );
        return key;
      });
    };
    const recording = (): ReturnType<typeof memoryStore> & { deleted: string[] } => {
      const store = memoryStore();
      const deleted: string[] = [];
      const del = store.delete;
      return Object.assign(store, {
        deleted,
        delete: (key: string) => {
          deleted.push(key);
          return del(key);
        },
      });
    };

    it('releases it for the full window on an overwrite, without deleting the object', async () => {
      const user = randomUlid();
      const store = recording();
      const ca = await vmFile(user, 'ca.txt');
      await putSharedFile({ pool: userPool, store }, { userId: user, path: 'ca.txt', body, actor });
      expect(store.deleted).toEqual([]);
      expect(await releaseWindow(user, ca)).toEqual({ rows: 1, sevenDays: true });
    });

    it('releases it for the full window on a delete, without deleting the object', async () => {
      const user = randomUlid();
      const store = recording();
      const ca = await vmFile(user, 'ca.txt');
      await deleteSharedFile({ pool: userPool, store }, { userId: user, path: 'ca.txt', actor });
      expect(store.deleted).toEqual([]);
      expect(await releaseWindow(user, ca)).toEqual({ rows: 1, sevenDays: true });
    });

    // T8, the TS half of the upsert parity with `record_release` (the Rust half is in
    // `tests/shared/sweep.rs`, and `release_sql_matches_the_platform_api` pins the two texts).
    it('moves the window forward when the same key is released a second time', async () => {
      const user = randomUlid();
      const store = recording();
      const ca = await vmFile(user, 'one.txt');
      await vmFile(user, 'two.txt');
      await deleteSharedFile({ pool: userPool, store }, { userId: user, path: 'one.txt', actor });
      await withUserContext(admin, user, (c) =>
        c.query(
          `UPDATE computer.shared_object_release
              SET released_at = released_at - interval '1 day',
                  delete_after = delete_after - interval '1 day'
            WHERE user_id = $1`,
          [user],
        ),
      );
      const aged = await withUserContext(admin, user, async (c) => {
        const res = await c.query<{ left: number }>(
          `SELECT extract(epoch FROM delete_after - clock_timestamp()) AS left
             FROM computer.shared_object_release WHERE user_id = $1 AND object_key = $2`,
          [user, ca],
        );
        return Number(res.rows[0]?.left);
      });
      expect(aged).toBeLessThan(6 * 86400 + 60);
      await deleteSharedFile({ pool: userPool, store }, { userId: user, path: 'two.txt', actor });
      const again = await withUserContext(admin, user, async (c) => {
        const res = await c.query<{ left: number }>(
          `SELECT extract(epoch FROM delete_after - clock_timestamp()) AS left
             FROM computer.shared_object_release WHERE user_id = $1 AND object_key = $2`,
          [user, ca],
        );
        return Number(res.rows[0]?.left);
      });
      expect(again).toBeGreaterThan(7 * 86400 - 60);
      expect(store.deleted).toEqual([]);
    });

    it('keeps the release row of a per-row key whose inline delete failed', async () => {
      const user = randomUlid();
      const store = memoryStore();
      const orphans: string[] = [];
      const deps = {
        pool: userPool,
        store: {
          ...store,
          delete: () => Promise.reject(new Error('object store answered 500')),
        },
        onOrphan: (key: string) => orphans.push(key),
      };
      const first = await putSharedFile(deps, { userId: user, path: 'f.txt', body, actor });
      const second = await putSharedFile(deps, { userId: user, path: 'f.txt', body, actor });
      expect(orphans).toEqual([first.objectKey]);
      expect(await releaseWindow(user, first.objectKey)).toEqual({ rows: 1, sevenDays: true });
      await deleteSharedFile(deps, { userId: user, path: 'f.txt', actor });
      expect(orphans).toEqual([first.objectKey, second.objectKey]);
      expect(await releaseWindow(user, second.objectKey)).toEqual({ rows: 1, sevenDays: true });
    });
  });
});
