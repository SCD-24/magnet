import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrate } from './migrate.js';
import {
  deleteSharedFile,
  listSharedFiles,
  moveSharedFile,
  putSharedFile,
} from './shared-files.js';
import { withUserContext } from './with-user-context.js';
import {
  A,
  B,
  NO_TENANT,
  PG_INSUFFICIENT_PRIVILEGE,
  PG_UNIQUE_VIOLATION,
  asTenant,
  dbUrl,
  expectDenied,
  fixture,
  inTx,
  memoryStore,
  randomUlid,
} from './__fixtures__/db.js';

const FILE_SQL = `INSERT INTO computer.shared_file
  (id, user_id, path, object_key, size_bytes, sha256, updated_by)
  VALUES ($1, $2, $3, 'k', 1, $4, 'test')`;
const SHA = 'a'.repeat(64);
const FILE_EVENT_SQL = `INSERT INTO event_log.event (id, user_id, type, occurred_at, source, trust)
  VALUES ($1, $2, $3, now(), $4, $5)`;
const agentA = fixture('A1');

describe.skipIf(!dbUrl)('shared files (0026, integration)', () => {
  it('isolates tenants for both file roles and denies unscoped access', async () => {
    await inTx(async (c) => {
      await asTenant(c, A);
      await c.query(FILE_SQL, [fixture('1'), A, 'docs/a.txt', SHA]);
      await asTenant(c, B);
      await c.query(FILE_SQL, [fixture('2'), B, 'docs/a.txt', SHA]);
      for (const role of ['platform_api_files', 'computer_service']) {
        await c.query('RESET ROLE');
        await c.query(`SET LOCAL ROLE ${role}`);
        await asTenant(c, A);
        const rows = await c.query<{ id: string }>('SELECT id FROM computer.shared_file');
        expect(rows.rows.map((r) => r.id)).toEqual([fixture('1')]);
        await asTenant(c, NO_TENANT);
        expect((await c.query('SELECT id FROM computer.shared_file')).rowCount).toBe(0);
        await asTenant(c, A);
        // WITH CHECK: a row for another tenant is rejected.
        await expectDenied(
          c,
          FILE_SQL,
          [fixture('3'), B, 'docs/b.txt', SHA],
          PG_INSUFFICIENT_PRIVILEGE,
        );
      }
    });
  });

  it('enforces one row per (user, path) and a sha256 shape', async () => {
    await inTx(async (c) => {
      await asTenant(c, A);
      await c.query('SET LOCAL ROLE platform_api_files');
      await c.query(FILE_SQL, [fixture('1'), A, 'docs/a.txt', SHA]);
      await expectDenied(c, FILE_SQL, [fixture('2'), A, 'docs/a.txt', SHA], PG_UNIQUE_VIOLATION);
      await expectDenied(c, FILE_SQL, [fixture('3'), A, 'docs/c.txt', 'xyz'], '23514');
    });
  });

  it('keeps other service roles out of the shared folder', async () => {
    await inTx(async (c) => {
      await asTenant(c, A);
      await c.query('SET LOCAL ROLE platform_api_reader');
      await expectDenied(c, 'SELECT id FROM computer.shared_file', [], PG_INSUFFICIENT_PRIVILEGE);
    });
  });

  it('lets platform_api_files append only user/platform-api shared_file.* events', async () => {
    await inTx(async (c) => {
      await asTenant(c, A);
      await c.query('SET LOCAL ROLE platform_api_files');
      await c.query(FILE_EVENT_SQL, [
        fixture('1'),
        A,
        'shared_file.created',
        'platform-api',
        'user',
      ]);
      const denied: [string, string, string, string][] = [
        [fixture('2'), 'shared_file.created', 'platform-api', 'untrusted'],
        [fixture('3'), 'shared_file.created', 'platform-api', 'system'],
        [fixture('4'), 'shared_file.created', `agent:${agentA}`, 'user'],
        [fixture('5'), 'task.created', 'platform-api', 'user'],
      ];
      for (const [id, type, source, trust] of denied) {
        await expectDenied(
          c,
          FILE_EVENT_SQL,
          [id, A, type, source, trust],
          PG_INSUFFICIENT_PRIVILEGE,
        );
      }
    });
  });

  it('lets computer_service append only untrusted agent:* shared_file.* events', async () => {
    await inTx(async (c) => {
      await asTenant(c, A);
      await c.query('SET LOCAL ROLE computer_service');
      await c.query(FILE_EVENT_SQL, [
        fixture('1'),
        A,
        'shared_file.updated',
        `agent:${agentA}`,
        'untrusted',
      ]);
      const denied: [string, string, string, string][] = [
        [fixture('2'), 'shared_file.updated', `agent:${agentA}`, 'user'],
        [fixture('3'), 'shared_file.updated', `agent:${agentA}`, 'system'],
        [fixture('4'), 'shared_file.updated', 'platform-api', 'untrusted'],
        [fixture('5'), 'agent.message', `agent:${agentA}`, 'untrusted'],
      ];
      for (const [id, type, source, trust] of denied) {
        await expectDenied(
          c,
          FILE_EVENT_SQL,
          [id, A, type, source, trust],
          PG_INSUFFICIENT_PRIVILEGE,
        );
      }
    });
  });

  it('gives the file roles no read, update or delete on the event log', async () => {
    await inTx(async (c) => {
      await asTenant(c, A);
      for (const role of ['platform_api_files', 'computer_service']) {
        await c.query('RESET ROLE');
        await c.query(`SET LOCAL ROLE ${role}`);
        await expectDenied(c, 'SELECT id FROM event_log.event', [], PG_INSUFFICIENT_PRIVILEGE);
        await expectDenied(
          c,
          "UPDATE event_log.event SET type = 'x' WHERE id = $1",
          [fixture('1')],
          PG_INSUFFICIENT_PRIVILEGE,
        );
        await expectDenied(
          c,
          'DELETE FROM event_log.event WHERE id = $1',
          [fixture('1')],
          PG_INSUFFICIENT_PRIVILEGE,
        );
      }
    });
  });
});

describe.skipIf(!dbUrl)('shared files operations (integration)', () => {
  let admin: pg.Pool;
  let userPool: pg.Pool;
  let agentPool: pg.Pool;

  /** Pool whose every connection runs as `role`. */
  const poolAs = (role: string): pg.Pool => {
    const pool = new pg.Pool({ connectionString: dbUrl, max: 2 });
    pool.on('connect', (client) => {
      void client.query(`SET ROLE ${role}`);
    });
    return pool;
  };

  beforeAll(async () => {
    await migrate(dbUrl);
    admin = new pg.Pool({ connectionString: dbUrl, max: 2 });
    userPool = poolAs('platform_api_files');
    agentPool = poolAs('computer_service');
  });

  afterAll(async () => {
    await Promise.all([admin?.end(), userPool?.end(), agentPool?.end()]);
  });

  const auditOf = (user: string): Promise<{ type: string; source: string; trust: string }[]> =>
    withUserContext(admin, user, async (c) => {
      const res = await c.query<{ type: string; source: string; trust: string }>(
        `SELECT type, source, trust FROM event_log.event
         WHERE user_id = $1 AND type LIKE 'shared_file.%' ORDER BY occurred_at, id`,
        [user],
      );
      return res.rows;
    });

  it('runs put, replace, move, list and delete with an audit row each', async () => {
    const user = randomUlid();
    const store = memoryStore();
    const deps = { pool: userPool, store };
    const actor = { kind: 'user' } as const;
    const text = (s: string): Uint8Array => new TextEncoder().encode(s);

    const created = await putSharedFile(deps, {
      userId: user,
      path: 'docs/a.txt',
      body: text('one'),
      actor,
      expectedVersion: 0,
    });
    expect(created).toMatchObject({ version: 1, sizeBytes: 3, updatedBy: 'platform-api' });
    expect(store.objects.size).toBe(1);

    const replaced = await putSharedFile(deps, {
      userId: user,
      path: 'docs/a.txt',
      body: text('three'),
      actor,
      expectedVersion: 1,
    });
    expect(replaced).toMatchObject({ version: 2, sizeBytes: 5 });
    expect([...store.objects.keys()]).toEqual([replaced.objectKey]);

    await expect(
      putSharedFile(deps, {
        userId: user,
        path: 'docs/a.txt',
        body: text('stale'),
        actor,
        expectedVersion: 1,
      }),
    ).rejects.toMatchObject({ name: 'SharedFileConflictError', actualVersion: 2 });
    expect([...store.objects.keys()]).toEqual([replaced.objectKey]);

    const moved = await moveSharedFile(deps, {
      userId: user,
      from: 'docs/a.txt',
      to: 'archive/a.txt',
      actor,
      expectedVersion: 2,
    });
    expect(moved).toMatchObject({
      path: 'archive/a.txt',
      version: 3,
      objectKey: replaced.objectKey,
    });

    await putSharedFile(deps, { userId: user, path: 'docs/b.txt', body: text('b'), actor });
    expect((await listSharedFiles(userPool, user)).map((f) => f.path)).toEqual([
      'archive/a.txt',
      'docs/b.txt',
    ]);
    expect((await listSharedFiles(userPool, user, { folder: 'docs' })).map((f) => f.path)).toEqual([
      'docs/b.txt',
    ]);
    expect((await listSharedFiles(userPool, user, { after: 'archive/a.txt' })).length).toBe(1);

    await expect(
      moveSharedFile(deps, { userId: user, from: 'archive/a.txt', to: 'docs/b.txt', actor }),
    ).rejects.toMatchObject({ name: 'SharedFileConflictError' });

    await deleteSharedFile(deps, {
      userId: user,
      path: 'archive/a.txt',
      actor,
      expectedVersion: 3,
    });
    await deleteSharedFile(deps, { userId: user, path: 'docs/b.txt', actor });
    expect(store.objects.size).toBe(0);
    await expect(
      deleteSharedFile(deps, { userId: user, path: 'docs/b.txt', actor }),
    ).rejects.toMatchObject({ name: 'SharedFileNotFoundError' });

    const audit = await auditOf(user);
    expect(audit.map((e) => e.type)).toEqual([
      'shared_file.created',
      'shared_file.updated',
      'shared_file.moved',
      'shared_file.created',
      'shared_file.deleted',
      'shared_file.deleted',
    ]);
    expect(audit.every((e) => e.source === 'platform-api' && e.trust === 'user')).toBe(true);
  });

  it('never reuses a version at a path that is re-created or moved onto', async () => {
    const user = randomUlid();
    const deps = { pool: userPool, store: memoryStore() };
    const actor = { kind: 'user' } as const;
    const put = (path: string, expectedVersion: number) =>
      putSharedFile(deps, { userId: user, path, body: new Uint8Array(1), actor, expectedVersion });
    const stale = { name: 'SharedFileConflictError' };

    await put('data.csv', 0);
    await put('data.csv', 1);
    await deleteSharedFile(deps, { userId: user, path: 'data.csv', actor, expectedVersion: 2 });
    expect(await put('data.csv', 0)).toMatchObject({ version: 3 });
    // A writer that last saw the deleted file is refused, not handed the new one.
    await expect(put('data.csv', 2)).rejects.toMatchObject({ ...stale, actualVersion: 3 });
    await expect(put('data.csv', 1)).rejects.toMatchObject(stale);

    await deleteSharedFile(deps, { userId: user, path: 'data.csv', actor, expectedVersion: 3 });
    await put('new.csv', 0);
    const moved = await moveSharedFile(deps, {
      userId: user,
      from: 'new.csv',
      to: 'data.csv',
      actor,
      expectedVersion: 1,
    });
    expect(moved).toMatchObject({ path: 'data.csv', version: 4 });
    await expect(
      deleteSharedFile(deps, { userId: user, path: 'data.csv', actor, expectedVersion: 3 }),
    ).rejects.toMatchObject(stale);

    expect((await auditOf(user)).map((e) => e.type)).toEqual([
      'shared_file.created',
      'shared_file.updated',
      'shared_file.deleted',
      'shared_file.created',
      'shared_file.deleted',
      'shared_file.created',
      'shared_file.moved',
    ]);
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

  it('isolates tenants through the API', async () => {
    const owner = randomUlid();
    const other = randomUlid();
    const store = memoryStore();
    const deps = { pool: userPool, store };
    const actor = { kind: 'user' } as const;
    await putSharedFile(deps, { userId: owner, path: 'x.txt', body: new Uint8Array(1), actor });
    expect(await listSharedFiles(userPool, other)).toEqual([]);
    await expect(
      deleteSharedFile(deps, { userId: other, path: 'x.txt', actor }),
    ).rejects.toMatchObject({ name: 'SharedFileNotFoundError' });
    await deleteSharedFile(deps, { userId: owner, path: 'x.txt', actor });
  });

  it('audits agent writes as untrusted agent:<id> and rejects a role/actor mismatch', async () => {
    const user = randomUlid();
    const store = memoryStore();
    const body = new Uint8Array(2);
    await putSharedFile(
      { pool: agentPool, store },
      { userId: user, path: 'agent.txt', body, actor: { kind: 'agent', agentId: agentA } },
    );
    const [event] = await auditOf(user);
    expect(event).toEqual({
      type: 'shared_file.created',
      source: `agent:${agentA}`,
      trust: 'untrusted',
    });

    // computer_service may not claim to be the user, and the denied write leaves nothing behind.
    const before = store.objects.size;
    await expect(
      putSharedFile(
        { pool: agentPool, store },
        { userId: user, path: 'forged.txt', body, actor: { kind: 'user' } },
      ),
    ).rejects.toMatchObject({ code: PG_INSUFFICIENT_PRIVILEGE });
    expect(store.objects.size).toBe(before);
    expect((await listSharedFiles(agentPool, user)).map((f) => f.path)).toEqual(['agent.txt']);
    await deleteSharedFile(
      { pool: agentPool, store },
      { userId: user, path: 'agent.txt', actor: { kind: 'agent', agentId: agentA } },
    );
  });
});
