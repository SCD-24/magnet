/**
 * Shared folder failure modes over real Postgres and MinIO (issue #190): quota under
 * concurrency, create/update races, object-store and database failures, a paused object store
 * and the 100 MiB size limit.
 *
 * Needs the same services as `shared-files-s3.db.test.ts`; skipped cleanly without them. The
 * pause test also needs `SHARED_FILES_S3_PID_FILE` or the pause/resume command variables.
 */
import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { SharedFileQuotaExceededError, putSharedFile, withUserContext } from '@magnet/db';
import { ulid } from 'ulid';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  HTTP,
  MAX_FILE_BYTES,
  QUOTA_BYTES,
  SLOW_TEST_MS,
  STORE_TIMEOUT_MS,
  call,
  code,
  configured,
  failWhenServicesRequiredButMissing,
  generated,
  head,
  live,
  put,
  raw,
  resetPair,
  rowOf,
  rows,
  sha256,
  startPair,
  wipe,
} from './shared-files-e2e-kit.js';
import type { FileJson } from './shared-files-e2e-kit.js';
import { integrationRequired, objectStorePause } from './shared-files-harness.js';
import type { S3Harness } from './shared-files-harness.js';

failWhenServicesRequiredButMissing();

describe.skipIf(!configured)('shared folder limits and failures (Postgres + MinIO)', () => {
  let h: S3Harness;
  let q: S3Harness;
  const puts: string[] = [];

  beforeAll(async () => {
    ({ h, q } = await startPair());
  });
  afterAll(async () => {
    await Promise.all([h?.close(), q?.close()]);
  });
  beforeEach(() => resetPair([h, q], puts));

  it('never lets concurrent uploads, agent writes included, exceed the quota', async () => {
    const chunk = Buffer.alloc(400, 'q');
    const results = await Promise.all(
      ['q0', 'q1', 'q2', 'q3'].map((n) => put(q, `quota/${n}.bin`, chunk)),
    );
    const statuses = results.map((r) => r.status).sort();
    expect(statuses).toEqual([
      HTTP.created,
      HTTP.created,
      HTTP.insufficientStorage,
      HTTP.insufficientStorage,
    ]);
    const stored = await rows(q, q.userA);
    expect(stored).toHaveLength(2);
    expect(stored.reduce((sum, r) => sum + r.size_bytes, 0)).toBeLessThanOrEqual(QUOTA_BYTES);
    // Rejected uploads leave no object behind.
    expect(await live(q, puts)).toBe(2);
    expect(q.orphans).toEqual([]);
    const refused = results.find((r) => r.status === HTTP.insufficientStorage);
    expect(await code(refused as Response)).toBe('quota_exceeded');

    // An agent's write counts against the same quota, and so does the user's afterwards.
    const agentDeps = { pool: q.agents, store: q.store };
    const agent = { kind: 'agent', agentId: ulid() } as const;
    const room = (path: string, bytes: number) =>
      putSharedFile(agentDeps, {
        userId: q.userA,
        path,
        body: Buffer.alloc(bytes, 'g'),
        actor: agent,
        quotaBytes: QUOTA_BYTES,
      });
    await expect(room('quota/agent-big.bin', 300)).rejects.toBeInstanceOf(
      SharedFileQuotaExceededError,
    );
    await room('quota/agent-ok.bin', 200);
    expect((await put(q, 'quota/over.bin', Buffer.alloc(1))).status).toBe(HTTP.insufficientStorage);
    // Replacing a file only counts its new size.
    const [first] = stored;
    const swap = await put(q, first?.path ?? '', Buffer.alloc(400));
    expect(swap.status).toBe(HTTP.ok);
    expect((await put(q, first?.path ?? '', Buffer.alloc(401))).status).toBe(
      HTTP.insufficientStorage,
    );
    await wipe(q);
    expect(await rows(q, q.userA)).toEqual([]);
  });

  it('serialises create and update races on one path', async () => {
    const creates = await Promise.all(
      [0, 1, 2, 3, 4].map((i) => put(h, 'race/one.txt', `c${i}`, { 'if-none-match': '*' })),
    );
    expect(creates.map((r) => r.status).sort()).toEqual([
      HTTP.created,
      HTTP.preconditionFailed,
      HTTP.preconditionFailed,
      HTTP.preconditionFailed,
      HTTP.preconditionFailed,
    ]);
    expect((await rowOf(h, h.userA, 'race/one.txt')).version).toBe(1);
    expect(await live(h, puts)).toBe(1);

    puts.length = 0;
    const updates = await Promise.all(
      [0, 1, 2, 3, 4].map((i) => put(h, 'race/one.txt', `u${i}`, { 'if-match': '"1"' })),
    );
    expect(updates.map((r) => r.status).sort()).toEqual([
      HTTP.ok,
      HTTP.preconditionFailed,
      HTTP.preconditionFailed,
      HTTP.preconditionFailed,
      HTTP.preconditionFailed,
    ]);
    const final = await rowOf(h, h.userA, 'race/one.txt');
    expect(final.version).toBe(2);
    expect(await live(h, [...new Set([...puts, final.object_key])])).toBe(1);
    await wipe(h);
  });

  it('leaves no orphan when the database write fails after the upload', async () => {
    // The row appears after the upload, before the write: the create-only write is refused.
    h.faults.afterPut = async (key) => {
      puts.push(key);
      // A competing writer: the same service role and tenant context the API's own writes use.
      await withUserContext(h.files, h.userA, (c) =>
        c.query(
          `INSERT INTO computer.shared_file (id, user_id, path, object_key, size_bytes, sha256, updated_by)
           VALUES ($1, $2, 'fail/db.txt', 'nowhere', 1, $3, 'platform-api')`,
          [ulid(), h.userA, sha256('x')],
        ),
      );
    };
    const res = await put(h, 'fail/db.txt', 'late', { 'if-none-match': '*' });
    expect(res.status).toBe(HTTP.preconditionFailed);
    expect(puts).toHaveLength(1);
    expect(await head(h, puts[0] ?? '')).toBe(HTTP.notFound);
    expect(h.orphans).toEqual([]);
    await withUserContext(h.files, h.userA, (c) =>
      c.query('DELETE FROM computer.shared_file WHERE user_id = $1', [h.userA]),
    );
  });

  it('removes the uploaded object when the transaction fails on a database error', async () => {
    // The user-role pool may not write an agent's audit event: the transaction aborts after the upload.
    const keys: string[] = [];
    const store = {
      put: (key: string, body: Uint8Array, type: string) => {
        keys.push(key);
        return h.store.put(key, body, type);
      },
      delete: (key: string) => h.store.delete(key),
    };
    await expect(
      putSharedFile(
        { pool: h.files, store },
        {
          userId: h.userA,
          path: 'fail/audit.txt',
          body: Buffer.from('x'),
          actor: { kind: 'agent', agentId: ulid() },
        },
      ),
    ).rejects.toMatchObject({ code: '42501' });
    expect(keys).toHaveLength(1);
    expect(await head(h, keys[0] ?? '')).toBe(HTTP.notFound);
    expect(await rows(h, h.userA, 'fail/audit.txt')).toEqual([]);
  });

  it('answers a clean JSON error when the object is missing or the store fails', async () => {
    await put(h, 'fail/get.txt', 'bytes');
    const { object_key: key } = await rowOf(h, h.userA, 'fail/get.txt');

    h.faults.failGet = true;
    const outage = await call(h, 'a', 'GET', '/v1/shared-files/fail/get.txt');
    expect(outage.status).toBe(HTTP.unavailable);
    expect(await code(outage)).toBe('shared_files_unavailable');
    h.faults.failGet = false;

    expect((await h.object('DELETE', key)).status).toBeLessThan(HTTP.badRequest);
    const gone = await call(h, 'a', 'GET', '/v1/shared-files/fail/get.txt');
    expect(gone.status).toBe(HTTP.notFound);
    expect(gone.headers.get('content-type')).toContain('application/json');
    expect(await code(gone)).toBe('not_found');
    // The row can still be removed.
    expect((await call(h, 'a', 'DELETE', '/v1/shared-files/fail/get.txt')).status).toBe(
      HTTP.noContent,
    );
    expect(await rows(h, h.userA)).toEqual([]);
  });

  it('keeps the delete when the object cannot be removed and reports the orphan', async () => {
    await put(h, 'fail/del.txt', 'bytes');
    const { object_key: key } = await rowOf(h, h.userA, 'fail/del.txt');
    h.faults.failDelete = true;
    const res = await call(h, 'a', 'DELETE', '/v1/shared-files/fail/del.txt');
    expect(res.status).toBe(HTTP.noContent);
    expect(await rows(h, h.userA)).toEqual([]);
    expect(h.orphans.map((o) => o.key)).toEqual([key]);
    expect(await head(h, key)).toBe(HTTP.ok);
    await h.object('DELETE', key);
  });

  const pause = objectStorePause();
  it.skipIf(pause === undefined && !integrationRequired())(
    'fails fast with 503 while the object store is paused, then recovers',
    async () => {
      if (pause === undefined) throw new Error('no object-store pause hook configured');
      await put(h, 'pause/before.txt', 'before');
      await pause.pause();
      try {
        const started = Date.now();
        const upload = await put(h, 'pause/during.txt', 'during');
        expect(upload.status).toBe(HTTP.unavailable);
        expect(await code(upload)).toBe('shared_files_unavailable');
        const download = await call(h, 'a', 'GET', '/v1/shared-files/pause/before.txt');
        expect(download.status).toBe(HTTP.unavailable);
        expect(Date.now() - started).toBeLessThan(STORE_TIMEOUT_MS * 4 + 3000);
        // Metadata endpoints do not need the store.
        expect((await call(h, 'a', 'GET', '/v1/shared-files?prefix=pause')).status).toBe(HTTP.ok);
      } finally {
        await pause.resume();
      }
      expect((await rows(h, h.userA, 'pause/during.txt')).length).toBe(0);
      expect(await (await call(h, 'a', 'GET', '/v1/shared-files/pause/before.txt')).text()).toBe(
        'before',
      );
      expect((await put(h, 'pause/after.txt', 'after')).status).toBe(HTTP.created);
      await wipe(h);
    },
    SLOW_TEST_MS,
  );

  it(
    'accepts a file of exactly 100 MiB and serves it back intact',
    async () => {
      const { stream, digest } = generated(MAX_FILE_BYTES);
      const res = await raw(h, 'PUT', '/v1/shared-files/big/max.bin', {
        body: stream,
        headers: { 'content-length': MAX_FILE_BYTES },
      });
      expect(res.status).toBe(HTTP.created);
      const file = JSON.parse(res.text) as FileJson;
      expect(file).toMatchObject({ size: MAX_FILE_BYTES, sha256: digest() });
      const got = await call(h, 'a', 'GET', '/v1/shared-files/big/max.bin');
      const back = createHash('sha256');
      let total = 0;
      for await (const part of Readable.fromWeb(
        got.body as Parameters<typeof Readable.fromWeb>[0],
      )) {
        back.update(part as Buffer);
        total += (part as Buffer).length;
      }
      expect(total).toBe(MAX_FILE_BYTES);
      expect(back.digest('hex')).toBe(digest());
      await wipe(h);
    },
    SLOW_TEST_MS,
  );

  it(
    'rejects 100 MiB + 1 with 413 before anything is uploaded',
    async () => {
      const over = MAX_FILE_BYTES + 1;
      const declared = await raw(h, 'PUT', '/v1/shared-files/big/over.bin', {
        body: generated(over).stream,
        headers: { 'content-length': over },
      }).catch((error: NodeJS.ErrnoException) => ({ status: 0, text: error.code ?? '' }));
      // The server may drop the connection right after answering; either way nothing is stored.
      if (declared.status !== 0) expect(declared.status).toBe(HTTP.tooLarge);
      const chunked = await raw(h, 'PUT', '/v1/shared-files/big/chunked.bin', {
        body: generated(over).stream,
      }).catch((error: NodeJS.ErrnoException) => ({ status: 0, text: error.code ?? '' }));
      if (chunked.status !== 0) expect(chunked.status).toBe(HTTP.tooLarge);
      expect(puts).toEqual([]);
      expect(await rows(h, h.userA)).toEqual([]);
    },
    SLOW_TEST_MS,
  );
});
