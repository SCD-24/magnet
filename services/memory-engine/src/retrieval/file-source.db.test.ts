/**
 * The files source over real Postgres, through runIndexer with a recording object store. The
 * runs commit through a pool, so every test holds the migration lock on a guard connection
 * (withGuard), uses fresh user ids and deletes its committed file rows in a finally block; the
 * guard's cleanup deletes the index rows. Waiting is done on pg_locks, never on time.
 * Skipped without DATABASE_URL.
 */
import { createHash } from 'node:crypto';
import { FILE_INDEX_MAX_BYTES } from '@magnet/api-contract/retrieval';
import { withUserContext } from '@magnet/db';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { backfillStep } from './backfill.js';
import { batchLoader, FILE_ROWS, prepareFiles } from './file-source.js';
import { fileText } from './file-text.js';
import { recordingStore } from './files-harness.js';
import type { RecordingStore } from './files-harness.js';
import { ensureUser, runIndexer } from './index-run.js';
import type { IndexRunDeps, IndexRunResult } from './index-run.js';
import { indexOne } from './index-write.js';
import {
  asTenant,
  createEngineRole,
  ENGINE_ROLE,
  hasDb,
  inTx,
  logger,
  openPool,
  queueOf,
  readAs,
  recordingPool,
  transactions,
  unique,
  waitBlocked,
  withGuard,
} from './retrieval-harness.js';
import { SOURCE_ROWS } from './sources.js';
import type { Db } from './sources.js';
import { sweep } from './sweep.js';

const WRITER = 'platform_api_files';
const OK: IndexRunResult = { users: 1, failed: 0, skipped: 0 };
const INSERT_SQL = `INSERT INTO computer.shared_file
    (id, user_id, path, object_key, size_bytes, content_type, sha256, updated_by)
  VALUES ($1, $2, $3, $4, $5, $6, $7, 'test')`;
const REWRITE_SQL = 'UPDATE computer.shared_file SET sha256 = $2, object_key = $3 WHERE id = $1';
const MOVE_SQL = 'UPDATE computer.shared_file SET path = $2 WHERE id = $1';
const DELETE_SQL = 'DELETE FROM computer.shared_file WHERE id = $1';
const CHUNKS_SQL = `SELECT source_id, chunk_no, scope, agent_id, thread_id, taint, trust, title,
    content, source_path, file_sha256
  FROM memory.index_chunk WHERE user_id = $1 AND source = 'file' ORDER BY source_id, chunk_no`;
const WRITE_READ = /SELECT sha256, path FROM computer\.shared_file/;

const enc = (s: string): Uint8Array => new TextEncoder().encode(s);
const sha = (b: Uint8Array): string => createHash('sha256').update(b).digest('hex');

type FileSeed = { path: string; body?: string | Uint8Array; key?: string; type?: string };
type Seeded = { id: string; key: string; sha: string };

describe.skipIf(!hasDb)('files source (requires DATABASE_URL)', () => {
  let pool: pg.Pool;
  beforeAll(() => {
    pool = openPool();
  });
  afterAll(async () => {
    await pool.end();
  });

  const commit = <T>(user: string, fn: (c: Db) => Promise<T>): Promise<T> =>
    withUserContext(pool, user, fn);
  /** Runs `fn` as the file writer of the platform, in a committed transaction of `user`. */
  const asWriter = <T>(user: string, fn: (c: Db) => Promise<T>): Promise<T> =>
    commit(user, async (c) => {
      await c.query(`SET LOCAL ROLE ${WRITER}`);
      return fn(c);
    });
  const chunks = async (user: string): Promise<Record<string, unknown>[]> =>
    readAs(pool, user, async (c) => (await c.query(CHUNKS_SQL, [user])).rows);
  const queue = (user: string) => readAs(pool, user, (c) => queueOf(c, user));
  const run = (user: string, deps: Partial<IndexRunDeps> = {}): Promise<IndexRunResult> =>
    runIndexer(recordingPool(pool, { users: [user] }).pool, { logger, ...deps });

  /** Stores the object and commits the file row; the key is the user's own unless given. */
  async function addFile(
    store: RecordingStore,
    user: string,
    seed: FileSeed & { size?: number },
  ): Promise<Seeded> {
    const id = unique();
    const key = seed.key ?? `shared/${user}/${unique()}`;
    const bytes = typeof seed.body === 'string' ? enc(seed.body) : (seed.body ?? enc('harbour'));
    store.objects.set(key, bytes);
    const row = [id, user, seed.path, key, seed.size ?? bytes.length, seed.type ?? 'text/plain'];
    await asWriter(user, (c) => c.query(INSERT_SQL, [...row, sha(bytes)]));
    return { id, key, sha: sha(bytes) };
  }

  /** New bytes under a new key for the file `id`. */
  async function rewrite(store: RecordingStore, user: string, id: string, body: string) {
    const key = `shared/${user}/${unique()}`;
    store.objects.set(key, enc(body));
    await asWriter(user, (c) => c.query(REWRITE_SQL, [id, sha(enc(body)), key]));
  }

  /**
   * An indexed user whose backfill and sweep are done (with the store unless `stored` is false);
   * the test then deletes its file rows.
   */
  async function withFiles(
    fn: (user: string, store: RecordingStore, guard: Db) => Promise<void>,
    stored = true,
  ): Promise<void> {
    const user = unique();
    const store = recordingStore();
    await withGuard(pool, [user], async (guard) => {
      try {
        await commit(user, (c) => ensureUser(c, user));
        expect(await run(user, stored ? { store } : {})).toEqual(OK);
        expect(await queue(user)).toEqual([]);
        await fn(user, store, guard);
      } finally {
        await asWriter(user, async (c) => {
          await c.query('DELETE FROM computer.shared_file WHERE user_id = $1', [user]);
          await c.query('DELETE FROM computer.shared_file_tombstone WHERE user_id = $1', [user]);
        });
      }
    });
  }

  it('indexes agent-folder, shared and upload files with the scope, ids and taint of their path', () =>
    withFiles(async (user, store) => {
      const [agent, thread] = [unique(), unique()];
      const cases = [
        [`agents/${agent}/notes.md`, { scope: 'agent_folder', agent_id: agent, taint: [] }],
        ['docs/plan.txt', { scope: 'shared', agent_id: null, taint: ['web'] }],
        [`uploads/${thread}/a.txt`, { scope: 'upload', thread_id: thread, taint: ['web'] }],
        [`docs/${'x'.repeat(400)}.txt`, { scope: 'shared', thread_id: null, taint: ['web'] }],
      ] as const;
      const want = [];
      for (const [path, scope] of cases) {
        const file = await addFile(store, user, { path, body: `body of ${path}` });
        want.push({
          ...scope,
          source_id: file.id,
          chunk_no: 0,
          trust: 'untrusted',
          title: path.slice(0, 300),
          content: `body of ${path}`,
          source_path: path,
          file_sha256: file.sha,
        });
      }
      expect(await run(user, { store })).toEqual(OK);
      const got = await chunks(user);
      expect(got).toHaveLength(cases.length);
      for (const w of want) {
        expect(got.find((c) => c['source_id'] === w.source_id)).toMatchObject(w);
      }
      expect(await queue(user)).toEqual([]);
    }));

  it('indexes a PDF from the text pdfText gives; a binary and an over-limit file get one path-only chunk', () =>
    withFiles(async (user, store) => {
      const pdfBytes = enc('%PDF-1.4 not parsed here');
      const pdf = vi.fn(async () => ({ text: '[page 1]\nharbour minutes', pages: 1 }));
      const text = vi.fn(fileText);
      const doc = await addFile(store, user, {
        path: 'docs/m.pdf',
        body: pdfBytes,
        type: 'application/pdf',
      });
      const bin = new Uint8Array([0x89, 0x50, 0, 0xff, 1]);
      const blob = await addFile(store, user, {
        path: 'docs/b.bin',
        body: bin,
        type: 'application/octet-stream',
      });
      const big = await addFile(store, user, {
        path: 'docs/big.txt',
        size: FILE_INDEX_MAX_BYTES + 1,
      });
      expect(await run(user, { store, extract: { pdf, text } })).toEqual(OK);
      expect(pdf).toHaveBeenCalledTimes(1);
      expect(pdf).toHaveBeenCalledWith(pdfBytes);
      expect(text.mock.calls.map((call) => call[1])).toEqual(['other']);
      const byId = new Map((await chunks(user)).map((c) => [c['source_id'], c]));
      expect(byId.size).toBe(3);
      expect(byId.get(doc.id)).toMatchObject({ content: '[page 1]\nharbour minutes' });
      expect(byId.get(blob.id)).toMatchObject({ content: 'docs/b.bin', file_sha256: blob.sha });
      expect(byId.get(big.id)).toMatchObject({
        content: 'docs/big.txt',
        source_path: 'docs/big.txt',
      });
      expect(store.calls.map((c) => c.key)).not.toContain(big.key);
    }));

  it("never fetches a key of another user's shape or with a dot segment; such a file gets a path-only chunk", () =>
    withFiles(async (user, store) => {
      const [other, ulid] = [unique(), unique()];
      const keys = [
        `${other}/${ulid}`,
        `shared/${other}/${ulid}`,
        `shared/${other}/${ulid}/${'a'.repeat(64)}`,
        `shared/${user}/../${other}/${ulid}`,
      ];
      const warn = vi.spyOn(logger, 'warn');
      const seeded = [];
      for (const [i, key] of keys.entries()) {
        seeded.push(await addFile(store, user, { path: `docs/k${i}.txt`, key, body: 'secret' }));
      }
      expect(await run(user, { store })).toEqual(OK);
      expect(store.calls).toEqual([]);
      const rows = await chunks(user);
      expect(rows.map((c) => c['content']).sort()).toEqual(keys.map((_, i) => `docs/k${i}.txt`));
      const logged = JSON.stringify(warn.mock.calls);
      for (const { id } of seeded) expect(logged).toContain(id);
      for (const key of keys) expect(logged).not.toContain(key);
      warn.mockRestore();
    }));

  it('leaves a file rewritten between prepare and write queued with attempts unchanged; the next run indexes it', () =>
    withFiles(async (user, store) => {
      const file = await addFile(store, user, { path: 'docs/a.txt', body: 'old' });
      let once = true;
      const text = vi.fn(async (bytes: Uint8Array, kind: Parameters<typeof fileText>[1]) => {
        if (once) {
          once = false;
          await rewrite(store, user, file.id, 'new');
        }
        return fileText(bytes, kind);
      });
      expect(await run(user, { store, extract: { text } })).toEqual(OK);
      expect(await chunks(user)).toEqual([]);
      expect(await queue(user)).toMatchObject([
        { source_id: file.id, attempts: 0, last_error: null },
      ]);
      expect(await run(user, { store })).toEqual(OK);
      expect(await chunks(user)).toMatchObject([{ content: 'new' }]);
      expect(await queue(user)).toEqual([]);
    }));

  it('re-scopes a file moved with the same bytes', () =>
    withFiles(async (user, store) => {
      const agent = unique();
      const file = await addFile(store, user, { path: 'docs/a.txt', body: 'same' });
      expect(await run(user, { store })).toEqual(OK);
      await asWriter(user, (c) => c.query(MOVE_SQL, [file.id, `agents/${agent}/a.txt`]));
      expect(await run(user, { store })).toEqual(OK);
      expect(await chunks(user)).toMatchObject([
        { scope: 'agent_folder', agent_id: agent, taint: [], source_path: `agents/${agent}/a.txt` },
      ]);
    }));

  it('clears the tombstone of a deleted file and leaves no chunk, also when the delete lands between prepare and write', () =>
    withFiles(async (user, store) => {
      const gone = await addFile(store, user, { path: 'docs/a.txt' });
      expect(await run(user, { store })).toEqual(OK);
      await asWriter(user, (c) => c.query(DELETE_SQL, [gone.id]));
      expect(await queue(user)).toMatchObject([{ source_id: gone.id }]);
      expect(await run(user, { store })).toEqual(OK);
      expect(await queue(user)).toEqual([]);
      expect(await chunks(user)).toEqual([]);

      const late = await addFile(store, user, { path: 'docs/b.txt' });
      const text = vi.fn(async (bytes: Uint8Array, kind: Parameters<typeof fileText>[1]) => {
        await asWriter(user, (c) => c.query(DELETE_SQL, [late.id]));
        return fileText(bytes, kind);
      });
      expect(await run(user, { store, extract: { text } })).toEqual(OK);
      expect(text).toHaveBeenCalledTimes(1);
      expect(await queue(user)).toEqual([]);
      expect(await chunks(user)).toEqual([]);
    }));

  it("indexes again in the next run a file write whose trigger waited on the batch's queue row", () =>
    withFiles(async (user, store, guard) => {
      const file = await addFile(store, user, { path: 'docs/a.txt', body: 'v1' });
      const key = `shared/${user}/${unique()}`;
      store.objects.set(key, enc('v2'));
      const writer = await pool.connect();
      try {
        const pid = (await writer.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!
          .pid;
        await writer.query('BEGIN');
        await asTenant(writer, user);
        await writer.query(`SET LOCAL ROLE ${WRITER}`);
        let write: Promise<unknown> | undefined;
        const before = async (text: string): Promise<void> => {
          if (write || !WRITE_READ.test(text)) return;
          write = writer.query(REWRITE_SQL, [file.id, sha(enc('v2')), key]);
          await waitBlocked(guard, pid);
        };
        const rec = recordingPool(pool, { users: [user], before });
        expect(await runIndexer(rec.pool, { logger, store })).toEqual(OK);
        await write;
        await writer.query('COMMIT');
      } finally {
        await writer.query('ROLLBACK').catch(() => undefined);
        writer.release();
      }
      expect(await chunks(user)).toMatchObject([{ content: 'v1' }]);
      expect(await queue(user)).toMatchObject([{ source_id: file.id, attempts: 0 }]);
      expect(await run(user, { store })).toEqual(OK);
      expect(await chunks(user)).toMatchObject([{ content: 'v2', file_sha256: sha(enc('v2')) }]);
    }));

  it('counts an object-store failure as an attempt without stopping other files; a row at 5 attempts is neither prepared nor drained', () =>
    withFiles(async (user, store) => {
      const missing = await addFile(store, user, { path: 'docs/missing.txt' });
      store.objects.delete(missing.key);
      const fine = await addFile(store, user, { path: 'docs/fine.txt', body: 'fine' });
      expect(await run(user, { store })).toEqual(OK);
      expect(await chunks(user)).toMatchObject([{ source_id: fine.id }]);
      expect(await queue(user)).toEqual([
        { source: 'file', source_id: missing.id, attempts: 1, last_error: 'object_store' },
      ]);
      await commit(user, (c) =>
        c.query('UPDATE memory.index_queue SET attempts = 5 WHERE user_id = $1', [user]),
      );
      store.calls.length = 0;
      expect(await run(user, { store })).toEqual(OK);
      expect(store.calls).toEqual([]);
      expect(await queue(user)).toMatchObject([{ source_id: missing.id, attempts: 5 }]);
    }));

  it('holds at most 20 rows per batch and fetches no object while a transaction of the run is open', () =>
    withFiles(async (user, store) => {
      for (let i = 0; i < 25; i += 1) await addFile(store, user, { path: `docs/${i}.txt` });
      const rec = recordingPool(pool, { users: [user] });
      const openAtGet: number[] = [];
      const get = store.get.bind(store);
      store.get = (key) => {
        openAtGet.push(rec.open());
        return get(key);
      };
      expect(await runIndexer(rec.pool, { logger, store })).toEqual(OK);
      expect(openAtGet).toEqual(Array.from({ length: 25 }, () => 0));
      const held = transactions(rec.log).map(
        (tx) => tx.filter((s) => s.text.includes('SKIP LOCKED')).length,
      );
      expect(held.filter((n) => n > 0)).toEqual([20, 5]);
      expect(await chunks(user)).toHaveLength(25);
    }));

  it('without a store clears a queued file and a tombstone; after the first hour the user is no longer listed', () =>
    withFiles(async (user, store) => {
      await addFile(store, user, { path: 'docs/a.txt' });
      const gone = await addFile(store, user, { path: 'docs/b.txt' });
      await asWriter(user, (c) => c.query(DELETE_SQL, [gone.id]));
      expect(await queue(user)).toHaveLength(2);
      expect(await run(user)).toEqual(OK);
      expect(await queue(user)).toEqual([]);
      expect(await chunks(user)).toEqual([]);
      expect(store.calls).toEqual([]);
      await commit(user, (c) =>
        c.query(
          `UPDATE memory.index_state SET enabled_at = now() - interval '61 minutes'
           WHERE user_id = $1`,
          [user],
        ),
      );
      expect(await run(user)).toEqual({ users: 0, failed: 0, skipped: 0 });
    }, false));

  it("works with only memory-engine's roles: no row lock on computer.shared_file", async () => {
    const user = unique();
    const store = recordingStore();
    await inTx(pool, user, async (c) => {
      await createEngineRole(c);
      await ensureUser(c, user);
      await c.query(`SET LOCAL ROLE ${WRITER}`);
      const key = `shared/${user}/${unique()}`;
      store.objects.set(key, enc('engine'));
      const id = unique();
      await c.query(INSERT_SQL, [id, user, 'docs/a.txt', key, 6, 'text/plain', sha(enc('engine'))]);
      await c.query('RESET ROLE');
      await c.query(`SET LOCAL ROLE ${ENGINE_ROLE}`);
      // The caller's transaction stands in for the pool: its BEGIN and COMMIT are not sent.
      const inner = {
        connect: async () => ({
          query: (text: string, values?: unknown[]) =>
            ['BEGIN', 'COMMIT', 'ROLLBACK'].includes(text) ? { rows: [] } : c.query(text, values),
          release: () => undefined,
        }),
      } as unknown as pg.Pool;
      const prepared = await prepareFiles(inner, store, user, [id]);
      const load = batchLoader(prepared);
      expect(await indexOne(c, user, { source: 'file', sourceId: id }, { load })).toBe('indexed');
      const rows = [...SOURCE_ROWS, FILE_ROWS];
      expect(await backfillStep(c, user, rows)).toMatchObject({ file: 1 });
      expect((await sweep(c, user, rows)).ran).toBe(true);
      const res = await c.query(CHUNKS_SQL, [user]);
      expect(res.rows).toMatchObject([{ source_id: id, content: 'engine' }]);
    });
  });
});
