import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrate } from './migrate.js';
import { AgentNotArchivedError, releaseAgentFolder } from './shared-files-agent.js';
import { withUserContext } from './with-user-context.js';
import { dbUrl, randomUlid } from './__fixtures__/db.js';

const SHA = 'a'.repeat(64);
const DAY_MS = 24 * 60 * 60 * 1000;
const WINDOW_DAYS = 7;
const FILE_SQL = `INSERT INTO computer.shared_file
  (id, user_id, path, object_key, size_bytes, sha256, updated_by)
  VALUES ($1, $2, $3, $4, 1, $5, 'test')`;
const INDEX_STATE_SQL = 'INSERT INTO memory.index_state (user_id) VALUES ($1)';
const CHUNK_SQL = `INSERT INTO memory.index_chunk
    (id, user_id, source, source_id, chunk_no, scope, content, trust, source_version, source_at,
     source_path, file_sha256)
  VALUES ($1, $2, 'file', $3, 0, 'shared', 'c', 'untrusted', 'v1', now(), 'p.txt', $4)`;
const CHUNKS_SQL = 'SELECT source_id FROM memory.index_chunk WHERE user_id = $1 ORDER BY 1';

interface Release {
  object_key: string;
  released_at: Date;
  delete_after: Date;
}

describe.skipIf(!dbUrl)('releaseAgentFolder (#1430 D1, integration)', () => {
  let admin: pg.Pool;
  let filesPool: pg.Pool;

  beforeAll(async () => {
    await migrate(dbUrl);
    admin = new pg.Pool({ connectionString: dbUrl, max: 2 });
    filesPool = new pg.Pool({ connectionString: dbUrl, max: 2 });
    filesPool.on('connect', (client) => {
      void client.query('SET ROLE platform_api_files');
    });
  });

  afterAll(async () => {
    await Promise.all([admin?.end(), filesPool?.end()]);
  });

  const addFile = (user: string, path: string, key: string): Promise<string> =>
    withUserContext(admin, user, async (c) => {
      const id = randomUlid();
      await c.query(FILE_SQL, [id, user, path, key, SHA]);
      return id;
    });

  const tombstones = (user: string): Promise<string[]> =>
    withUserContext(admin, user, async (c) => {
      const res = await c.query<{ path: string }>(
        'SELECT path FROM computer.shared_file_tombstone WHERE user_id = $1 ORDER BY path',
        [user],
      );
      return res.rows.map((r) => r.path);
    });

  /** Makes `user` indexed and gives each file id one retrieval chunk, as the memory writer. */
  const indexFiles = (user: string, ids: string[]): Promise<void> =>
    withUserContext(admin, user, async (c) => {
      await c.query('SET LOCAL ROLE memory_engine_writer');
      await c.query(INDEX_STATE_SQL, [user]);
      for (const id of ids) await c.query(CHUNK_SQL, [randomUlid(), user, id, SHA]);
    });

  const chunkSources = (user: string): Promise<string[]> =>
    withUserContext(admin, user, async (c) => {
      await c.query('SET LOCAL ROLE memory_engine_writer');
      const res = await c.query<{ source_id: string }>(CHUNKS_SQL, [user]);
      return res.rows.map((r) => r.source_id);
    });

  const paths = (user: string): Promise<string[]> =>
    withUserContext(admin, user, async (c) => {
      const res = await c.query<{ path: string }>(
        'SELECT path FROM computer.shared_file WHERE user_id = $1 ORDER BY path',
        [user],
      );
      return res.rows.map((r) => r.path);
    });

  const releases = (user: string): Promise<Release[]> =>
    withUserContext(admin, user, async (c) => {
      const res = await c.query<Release>(
        `SELECT object_key, released_at, delete_after FROM computer.shared_object_release
         WHERE user_id = $1 ORDER BY object_key`,
        [user],
      );
      return res.rows;
    });

  const run = (user: string, agent: string) =>
    withUserContext(filesPool, user, (c) => releaseAgentFolder(c, user, agent));

  it('releases the keys of the agent folder only, keeps every other row and user untouched', async () => {
    const [user, other, agent, agent2] = [randomUlid(), randomUlid(), randomUlid(), randomUlid()];
    const webKey = `${user}/${randomUlid()}`;
    const toolKey = `shared/${user}/${randomUlid()}`;
    const caKey = `shared/${user}/${agent}/${SHA}`;
    const rootKey = `shared/${user}/${agent}/${'b'.repeat(64)}`;
    const otherAgentKey = `shared/${user}/${agent2}/${SHA}`;
    const mine = [
      await addFile(user, `agents/${agent}/a.txt`, webKey),
      await addFile(user, `agents/${agent}/sub/b.txt`, toolKey),
      await addFile(user, `agents/${agent}/c.bin`, caKey),
    ];
    const rootId = await addFile(user, 'root.txt', rootKey); // the agent wrote it into the shared root
    const agent2Id = await addFile(user, `agents/${agent2}/x.txt`, otherAgentKey);
    await indexFiles(user, [...mine, rootId, agent2Id]);
    await addFile(user, `agents/${agent}x/near.txt`, `${user}/${randomUlid()}`); // prefix lookalike
    const otherKey = `shared/${other}/${agent}/${SHA}`;
    await addFile(other, `agents/${agent}/a.txt`, otherKey);

    const done = await run(user, agent);

    expect(done).toEqual({ filesDeleted: 3, keysReleased: 3, keysSkipped: 0 });
    expect((await releases(user)).map((r) => r.object_key)).toEqual(
      [webKey, toolKey, caKey].sort(),
    );
    expect(await paths(user)).toEqual(
      [`agents/${agent2}/x.txt`, `agents/${agent}x/near.txt`, 'root.txt'].sort(),
    );
    // One tombstone per deleted path reaches the change feed; nothing else got one (#1430 test 1).
    expect(await tombstones(user)).toEqual(
      [`agents/${agent}/a.txt`, `agents/${agent}/c.bin`, `agents/${agent}/sub/b.txt`].sort(),
    );
    // Retrieval forgets the deleted paths and keeps every other source (test 11).
    expect(await chunkSources(user)).toEqual([rootId, agent2Id].sort());
    // The second user's row and keys are not touched, and nothing was released for them.
    expect(await paths(other)).toEqual([`agents/${agent}/a.txt`]);
    expect(await releases(other)).toEqual([]);
  });

  it('opens a 7-day window from the database clock and makes nothing due now', async () => {
    const [user, agent] = [randomUlid(), randomUlid()];
    await addFile(user, `agents/${agent}/a.txt`, `shared/${user}/${agent}/${SHA}`);
    await run(user, agent);

    const [row] = await releases(user);
    expect(row).toBeDefined();
    const window = row!.delete_after.getTime() - row!.released_at.getTime();
    expect(Math.abs(window - WINDOW_DAYS * DAY_MS)).toBeLessThan(1000);
    expect(row!.delete_after.getTime()).toBeGreaterThan(Date.now() + (WINDOW_DAYS - 1) * DAY_MS);
    // Nothing is due, so the sweep has nothing to delete for this user before the window ends.
    const due = await admin.query<{ user_id: string }>(
      'SELECT user_id FROM computer.users_with_due_releases(1000)',
    );
    expect(due.rows.map((r) => r.user_id)).not.toContain(user);
  });

  it('keeps a root row that shares the released content-addressed key', async () => {
    const [user, agent] = [randomUlid(), randomUlid()];
    const shared = `shared/${user}/${agent}/${SHA}`;
    await addFile(user, `agents/${agent}/a.txt`, shared);
    await addFile(user, 'copy.txt', shared);
    await run(user, agent);

    // The key has a release row, but a row still references it: the sweep's re-check keeps it.
    expect((await releases(user)).map((r) => r.object_key)).toEqual([shared]);
    expect(await paths(user)).toEqual(['copy.txt']);
  });

  it('moves an existing release row forward and a second run finds nothing', async () => {
    const [user, agent] = [randomUlid(), randomUlid()];
    const key = `${user}/${randomUlid()}`;
    await addFile(user, `agents/${agent}/a.txt`, key);
    await withUserContext(admin, user, async (c) => {
      await c.query(
        `INSERT INTO computer.shared_object_release (user_id, object_key, released_at, delete_after)
         VALUES ($1, $2, now() - interval '3 days', now() + interval '4 days')`,
        [user, key],
      );
    });
    await run(user, agent);
    const [row] = await releases(user);
    expect(row!.delete_after.getTime()).toBeGreaterThan(Date.now() + (WINDOW_DAYS - 1) * DAY_MS);

    expect(await run(user, agent)).toEqual({ filesDeleted: 0, keysReleased: 0, keysSkipped: 0 });
    expect(await releases(user)).toHaveLength(1);
  });

  it('skips a key outside the user prefix instead of failing the delete', async () => {
    const [user, agent] = [randomUlid(), randomUlid()];
    await addFile(user, `agents/${agent}/odd.txt`, 'legacy-key');
    await addFile(user, `agents/${agent}/ok.txt`, `${user}/${randomUlid()}`);
    expect(await run(user, agent)).toEqual({ filesDeleted: 2, keysReleased: 1, keysSkipped: 1 });
    expect(await paths(user)).toEqual([]);
    // The skipped key has no release row, so the audit payload is its only record (count only).
    expect(await payloads(user)).toEqual([
      { agent_id: agent, files: 2, keys_released: 1, keys_skipped: 1 },
    ]);
  });

  it('writes one user-trust audit event and rolls the rows and releases back together', async () => {
    const [user, agent] = [randomUlid(), randomUlid()];
    await addFile(user, `agents/${agent}/a.txt`, `${user}/${randomUlid()}`);
    await expect(
      withUserContext(filesPool, user, async (c) => {
        await releaseAgentFolder(c, user, agent);
        throw new Error('later step failed');
      }),
    ).rejects.toThrow('later step failed');
    expect(await paths(user)).toEqual([`agents/${agent}/a.txt`]);
    expect(await releases(user)).toEqual([]);
    expect(await events(user)).toEqual([]);

    await run(user, agent);
    expect(await events(user)).toEqual([
      { type: 'shared_file.agent_folder_deleted', source: 'platform-api', trust: 'user' },
    ]);
    // The payload is counts and the agent id only: no path and no object key (#1430 E4).
    expect(await payloads(user)).toEqual([
      { agent_id: agent, files: 1, keys_released: 1, keys_skipped: 0 },
    ]);
  });

  const payloads = (user: string) =>
    withUserContext(admin, user, async (c) => {
      const res = await c.query<{ payload: unknown }>(
        `SELECT payload FROM event_log.event
         WHERE user_id = $1 AND type = 'shared_file.agent_folder_deleted'`,
        [user],
      );
      return res.rows.map((r) => r.payload);
    });

  const events = (user: string) =>
    withUserContext(admin, user, async (c) => {
      const res = await c.query<{ type: string; source: string; trust: string }>(
        `SELECT type, source, trust FROM event_log.event
         WHERE user_id = $1 AND type LIKE 'shared_file.%'`,
        [user],
      );
      return res.rows;
    });

  /** Registers `user` and `agent` in the registry with `status` (the platform inserts them as the login). */
  const registerAgent = (user: string, agent: string, status: string): Promise<void> =>
    withUserContext(admin, user, async (c) => {
      await c.query('INSERT INTO registry."user" (id, username) VALUES ($1, $2)', [
        user,
        `rf-${user}`,
      ]);
      await c.query('INSERT INTO registry.agent (id, owner_id, status) VALUES ($1, $2, $3)', [
        agent,
        user,
        status,
      ]);
    });

  const setStatus = (user: string, agent: string, status: string): Promise<void> =>
    withUserContext(admin, user, async (c) => {
      await c.query('UPDATE registry.agent SET status = $2 WHERE id = $1', [agent, status]);
    });

  it('refuses an agent that is active, writes nothing, and releases it once archived (N3)', async () => {
    const [user, other, agent] = [randomUlid(), randomUlid(), randomUlid()];
    await registerAgent(user, agent, 'active');
    await addFile(user, `agents/${agent}/a.txt`, `${user}/${randomUlid()}`);
    // Unarchived after the caller's own check: the re-check inside the transaction refuses.
    await expect(run(user, agent)).rejects.toBeInstanceOf(AgentNotArchivedError);
    expect(await paths(user)).toEqual([`agents/${agent}/a.txt`]);
    expect(await releases(user)).toEqual([]);
    expect(await events(user)).toEqual([]);

    // A paused agent is not archived either.
    await setStatus(user, agent, 'paused');
    await expect(run(user, agent)).rejects.toBeInstanceOf(AgentNotArchivedError);
    expect(await paths(user)).toEqual([`agents/${agent}/a.txt`]);

    // Another tenant's agent id reads as gone (the function is tenant-checked), so it cannot be
    // used to probe the registry and releases only the caller's own folder rows.
    await addFile(other, `agents/${agent}/a.txt`, `${other}/${randomUlid()}`);
    expect((await run(other, agent)).filesDeleted).toBe(1);
    expect(await paths(user)).toEqual([`agents/${agent}/a.txt`]);

    await setStatus(user, agent, 'archived');
    expect((await run(user, agent)).filesDeleted).toBe(1);
    expect(await paths(user)).toEqual([]);
    expect(await releases(user)).toHaveLength(1);
  });

  it('releases a folder of 20000 rows inside the 30 s statement timeout (infosec L1)', async () => {
    const [user, agent] = [randomUlid(), randomUlid()];
    const rows = 20_000;
    const idPrefix = randomUlid().slice(0, 14); // + 12 hex digits = a 26-char ULID per row
    await withUserContext(admin, user, async (c) => {
      await c.query(
        `INSERT INTO computer.shared_file
           (id, user_id, path, object_key, size_bytes, sha256, updated_by)
         SELECT $5::text || lpad(upper(to_hex(n)), 12, '0'), $1::text,
                'agents/' || $2::text || '/f' || n,
                'shared/' || $1::text || '/' || $2::text || '/k' || n, 1, $3::text, 'test'
         FROM generate_series(1, $4::int) AS n`,
        [user, agent, SHA, rows, idPrefix],
      );
    });
    const started = Date.now();
    const done = await withUserContext(filesPool, user, async (c) => {
      await c.query("SET LOCAL statement_timeout = '30s'");
      return releaseAgentFolder(c, user, agent);
    });
    const took = Date.now() - started;
    expect(done).toEqual({ filesDeleted: rows, keysReleased: rows, keysSkipped: 0 });
    expect(await paths(user)).toEqual([]);
    expect(took).toBeLessThan(30_000);
    console.info(`releaseAgentFolder: ${rows} rows in ${took} ms`);
  }, 60_000);

  it('refuses a malformed agent id before touching the database', async () => {
    const user = randomUlid();
    for (const bad of ['agents/../x', '%', '_', '', `${randomUlid()}%`]) {
      await expect(run(user, bad)).rejects.toThrow('agentId must be a ULID');
    }
  });
});
