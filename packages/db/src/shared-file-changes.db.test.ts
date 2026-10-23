import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrate } from './migrate.js';
import { withUserContext } from './with-user-context.js';
import {
  A,
  B,
  NO_TENANT,
  PG_INSUFFICIENT_PRIVILEGE,
  asTenant,
  dbUrl,
  expectDenied,
  fixture,
  inTx,
  randomUlid,
} from './__fixtures__/db.js';

const FILE_SQL = `INSERT INTO computer.shared_file
  (id, user_id, path, object_key, size_bytes, sha256, updated_by)
  VALUES ($1, $2, $3, 'k', 1, $4, 'test')`;
const TOMBSTONE_SQL = `INSERT INTO computer.shared_file_tombstone
  (user_id, path, version, sha256, change_seq) VALUES ($1, $2, 1, $3, 1)`;
const SHA = 'a'.repeat(64);
const SHA2 = 'b'.repeat(64);
const LOCK_WAIT_MS = 5_000;

interface Live {
  path: string;
  seq: number;
}
interface Tombstone {
  path: string;
  version: number;
  sha256: string;
  seq: number;
}

describe.skipIf(!dbUrl)('shared file change feed (0059, integration)', () => {
  let userPool: pg.Pool;

  beforeAll(async () => {
    await migrate(dbUrl);
    userPool = new pg.Pool({ connectionString: dbUrl, max: 2 });
    userPool.on('connect', (client) => {
      void client.query('SET ROLE platform_api_files');
    });
  });

  afterAll(async () => {
    await userPool?.end();
  });

  /** Run `sql` statements in one committed platform_api_files transaction for `user`. */
  const write = (user: string, ...steps: [string, unknown[]][]): Promise<void> =>
    withUserContext(userPool, user, async (c) => {
      for (const [sql, params] of steps) await c.query(sql, params);
    });

  const insert = (user: string, path: string, sha = SHA): [string, unknown[]] => [
    FILE_SQL,
    [randomUlid(), user, path, sha],
  ];

  const live = (user: string): Promise<Live[]> =>
    withUserContext(userPool, user, async (c) => {
      const res = await c.query<{ path: string; seq: string }>(
        'SELECT path, change_seq AS seq FROM computer.shared_file ORDER BY path',
      );
      return res.rows.map((r) => ({ path: r.path, seq: Number(r.seq) }));
    });

  const tombstones = (user: string): Promise<Tombstone[]> =>
    withUserContext(userPool, user, async (c) => {
      const res = await c.query<{ path: string; version: number; sha256: string; seq: string }>(
        `SELECT path, version, sha256, change_seq AS seq
         FROM computer.shared_file_tombstone ORDER BY path`,
      );
      return res.rows.map((r) => ({ ...r, seq: Number(r.seq) }));
    });

  it('leaves one tombstone with the last version and sha, sequenced after every live row', async () => {
    const user = randomUlid();
    await write(user, insert(user, 'a.txt'), insert(user, 'b.txt'));
    await write(user, [
      "UPDATE computer.shared_file SET version = 2, sha256 = $1 WHERE path = 'a.txt'",
      [SHA2],
    ]);
    await write(user, ["DELETE FROM computer.shared_file WHERE path = 'a.txt'", []]);

    const rows = await live(user);
    const [stone, ...rest] = await tombstones(user);
    expect(rest).toEqual([]);
    expect(stone).toMatchObject({ path: 'a.txt', version: 2, sha256: SHA2 });
    expect(rows.map((r) => r.path)).toEqual(['b.txt']);
    expect(stone?.seq).toBeGreaterThan(Math.max(...rows.map((r) => r.seq)));
  });

  it('leaves a tombstone at the old path of a move, sequenced after the moved row', async () => {
    const user = randomUlid();
    await write(user, insert(user, 'docs/a.txt'));
    await write(user, [
      "UPDATE computer.shared_file SET path = 'archive/a.txt', version = version + 1",
      [],
    ]);

    const [moved] = await live(user);
    const stones = await tombstones(user);
    expect(moved?.path).toBe('archive/a.txt');
    expect(stones).toMatchObject([{ path: 'docs/a.txt', version: 1, sha256: SHA }]);
    expect(stones[0]?.seq).toBeGreaterThan(moved?.seq ?? Infinity);
  });

  it('removes a tombstone when its path is written again, by insert or by move', async () => {
    const user = randomUlid();
    const del = (path: string): [string, unknown[]] => [
      'DELETE FROM computer.shared_file WHERE path = $1',
      [path],
    ];
    await write(user, insert(user, 'a.txt'), insert(user, 'b.txt'), insert(user, 'c.txt'));
    await write(user, del('a.txt'), del('b.txt'));
    expect((await tombstones(user)).map((t) => t.path)).toEqual(['a.txt', 'b.txt']);

    await write(user, insert(user, 'a.txt', SHA2));
    await write(user, ["UPDATE computer.shared_file SET path = 'b.txt' WHERE path = 'c.txt'", []]);
    expect((await tombstones(user)).map((t) => t.path)).toEqual(['c.txt']);

    // A second delete of a path replaces its tombstone rather than adding one.
    await write(user, del('a.txt'));
    await write(user, insert(user, 'a.txt'));
    await write(user, del('a.txt'));
    const stones = await tombstones(user);
    expect(stones.map((t) => t.path)).toEqual(['a.txt', 'c.txt']);
    expect(stones[0]?.sha256).toBe(SHA);
  });

  /** Resolve once backend `pid` waits on an advisory lock; fail if `done()` first. */
  const waitsOnAdvisoryLock = async (pid: number, done: () => boolean): Promise<void> => {
    const watcher = new pg.Client({ connectionString: dbUrl });
    await watcher.connect();
    try {
      const deadline = Date.now() + LOCK_WAIT_MS;
      while (Date.now() < deadline) {
        const res = await watcher.query<{ wait_event: string | null }>(
          'SELECT wait_event FROM pg_stat_activity WHERE pid = $1',
          [pid],
        );
        if (res.rows[0]?.wait_event === 'advisory') return;
        if (done()) throw new Error('the second writer did not wait for the first to commit');
      }
      throw new Error(`the second writer was not seen waiting within ${LOCK_WAIT_MS} ms`);
    } finally {
      await watcher.end();
    }
  };

  it('orders changes by commit: a second writer waits until the first commits', async () => {
    const user = randomUlid();
    let settled = false;
    let second: Promise<void> | undefined;
    await withUserContext(userPool, user, async (tx1) => {
      await tx1.query(...insert(user, 'first.txt'));
      let started: (pid: number) => void = () => undefined;
      const pid = new Promise<number>((resolve) => (started = resolve));
      second = withUserContext(userPool, user, async (c) => {
        const res = await c.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
        started(res.rows[0]?.pid ?? 0);
        await c.query(...insert(user, 'second.txt'));
      });
      second.then(
        () => (settled = true),
        () => {
          settled = true;
          started(0);
        },
      );
      // tx1 drew its sequence value first and has not committed; the second writer must block.
      await waitsOnAdvisoryLock(await pid, () => settled);
    });
    await second;

    const [first, later] = await live(user);
    expect(first?.path).toBe('first.txt');
    expect(first?.seq).toBeLessThan(later?.seq ?? -Infinity);
  });

  it('isolates tombstones by tenant for both file roles', async () => {
    await inTx(async (c) => {
      for (const role of ['platform_api_files', 'computer_service']) {
        const path = `${role}.txt`;
        await c.query('RESET ROLE');
        await c.query(`SET LOCAL ROLE ${role}`);
        await asTenant(c, A);
        await c.query(FILE_SQL, [fixture(role === 'computer_service' ? '2' : '1'), A, path, SHA]);
        await c.query('DELETE FROM computer.shared_file WHERE path = $1', [path]);
        const own = await c.query<{ path: string }>(
          'SELECT path FROM computer.shared_file_tombstone WHERE path = $1',
          [path],
        );
        expect(own.rows).toEqual([{ path }]);
        await expectDenied(c, TOMBSTONE_SQL, [B, 'x.txt', SHA], PG_INSUFFICIENT_PRIVILEGE);
        for (const other of [B, NO_TENANT]) {
          await asTenant(c, other);
          const seen = await c.query('SELECT path FROM computer.shared_file_tombstone');
          expect(seen.rowCount).toBe(0);
        }
      }
    });
  });
});
