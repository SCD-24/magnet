/**
 * Pinned documents over real Postgres, read and written as a role with exactly memory-engine's two
 * privilege roles. Most tests run in one transaction that takes the migration lock first and is
 * always rolled back (inTx of retrieval-harness.ts); the pin functions' own transactions become
 * savepoints of it. The two concurrent-create tests commit through a pool under withGuard, wait on
 * pg_locks (never on time) and delete their pins in a finally block.
 * Skipped without DATABASE_URL.
 */
import { createHash } from 'node:crypto';
import { Code, ConnectError, createContextValues } from '@connectrpc/connect';
import type { HandlerContext } from '@connectrpc/connect';
import { ObjectStoreError, withUserContext } from '@magnet/db';
import { peerSpiffeId, spiffeId } from '@magnet/service-kit';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { RetrievalSettings } from '../config.js';
import { recordingStore } from './files-harness.js';
import type { RecordingStore } from './files-harness.js';
import type { PdfText } from './pdf-text.js';
import { deletePin, pinsHandlers, setPinTrusted } from './pins-service.js';
import { createPin, listPins, pinnedFor, refreshPin } from './pins.js';
import type { PdfExtract, PinSource } from './pins.js';
import {
  asTenant,
  createEngineRole,
  ENGINE_ROLE,
  hasDb,
  inTx,
  openPool,
  unique,
  withGuard,
} from './retrieval-harness.js';

const FILE_SQL = `INSERT INTO computer.shared_file
    (id, user_id, path, object_key, size_bytes, content_type, sha256, updated_by)
  VALUES ($1, $2, $3, $4, $5, $6, $7, 'test')`;
const REWRITE_SQL = 'UPDATE computer.shared_file SET sha256 = $2, size_bytes = $3 WHERE path = $1';
const REMOVE_SQL = 'DELETE FROM computer.shared_file WHERE path = $1';
const PIN_LOCK_SQL = `SELECT pg_advisory_xact_lock(hashtextextended('pins:' || $1::text, 0))`;
/** Backends waiting for the agent's pin lock (a bigint key: classid high, objid low 32 bits). */
const WAITING_SQL = `SELECT count(*)::int AS n FROM pg_locks l,
    (SELECT hashtextextended('pins:' || $1::text, 0) AS k) h
  WHERE l.locktype = 'advisory' AND NOT l.granted AND l.objsubid = 1
    AND l.classid::text::bigint = (h.k >> 32) & 4294967295
    AND l.objid::text::bigint = h.k & 4294967295`;

/** The store's transaction statements, as savepoints of the test transaction. */
const NESTED: Record<string, string> = {
  BEGIN: 'SAVEPOINT pins_store',
  COMMIT: 'RELEASE SAVEPOINT pins_store',
  ROLLBACK: 'ROLLBACK TO SAVEPOINT pins_store',
};

/** A pool whose one client is the test transaction, switched to the engine role. */
function txPool(c: pg.PoolClient): pg.Pool {
  const client = {
    query: (sql: string, params?: unknown[]) => c.query(NESTED[sql] ?? sql, params),
    release: () => undefined,
  };
  const connect = async () => {
    await c.query('RESET ROLE');
    await c.query(`SET LOCAL ROLE ${ENGINE_ROLE}`);
    return client;
  };
  return { connect } as unknown as pg.Pool;
}

const sha = (body: string | Uint8Array): string => createHash('sha256').update(body).digest('hex');
const typed = (text: string, title = 'notes'): PinSource => ({ title, text });
const noPdf: PdfExtract = () => Promise.reject(new Error('the PDF extractor must not run'));

interface FileSeed {
  path: string;
  body?: string | Uint8Array;
  key?: string;
  contentType?: string;
  size?: number;
}

/** Stores a shared file row of `user` (as the test role) and its bytes; returns the object key. */
async function seedFile(c: pg.PoolClient, store: RecordingStore, user: string, seed: FileSeed) {
  const key = seed.key ?? `shared/${user}/${unique()}`;
  const body =
    typeof seed.body === 'string' || seed.body === undefined
      ? new TextEncoder().encode(seed.body ?? 'hello harbour')
      : seed.body;
  await c.query('RESET ROLE');
  await asTenant(c, user);
  const type = seed.contentType ?? 'text/plain';
  const values = [unique(), user, seed.path, key, seed.size ?? body.length, type, sha(body)];
  await c.query(FILE_SQL, values);
  store.objects.set(key, body);
  return key;
}

/** Rewrites the file at `path` with `body`: new bytes in the store, new sha256 on the row. */
async function rewrite(
  c: pg.PoolClient,
  store: RecordingStore,
  user: string,
  key: string,
  path: string,
  body: string,
) {
  const bytes = new TextEncoder().encode(body);
  await c.query('RESET ROLE');
  await asTenant(c, user);
  await c.query(REWRITE_SQL, [path, sha(bytes), bytes.length]);
  store.objects.set(key, bytes);
}

/** Removes the file row at `path` of `user`. */
async function removeFile(c: pg.PoolClient, user: string, path: string): Promise<void> {
  await c.query('RESET ROLE');
  await asTenant(c, user);
  await c.query(REMOVE_SQL, [path]);
}

const settings = (enabled: boolean): RetrievalSettings => ({
  enabled,
  intervalMs: 0,
  embeddingModel: { provider: 'openai', model: 'embed-small' },
  gatewayUrl: 'http://gateway',
});

const api = (): HandlerContext =>
  ({ values: createContextValues().set(peerSpiffeId, spiffeId('platform-api')) }) as HandlerContext;

const errorOf = (p: Promise<unknown>): Promise<ConnectError> =>
  p.then(
    () => {
      throw new Error('expected a rejection');
    },
    (e: unknown) => ConnectError.from(e),
  );

/** Expects `p` to be refused with `code` and its message to be the code alone. */
async function refused(p: Promise<unknown>, message: string, code: Code): Promise<void> {
  const err = await errorOf(p);
  expect([err.rawMessage, err.code]).toEqual([message, code]);
}

describe.skipIf(!hasDb)('pinned documents (requires DATABASE_URL)', () => {
  let pool: pg.Pool;
  beforeAll(() => {
    pool = openPool();
  });
  afterAll(async () => {
    await pool.end();
  });

  type Ctx = { c: pg.PoolClient; p: pg.Pool; user: string; agent: string; store: RecordingStore };
  /** Runs `fn` with a fresh user and agent, the engine role and a pool over the test transaction. */
  const run = (fn: (t: Ctx) => Promise<void>) => {
    const [user, agent] = [unique(), unique()];
    return inTx(pool, user, async (c) => {
      await createEngineRole(c);
      await fn({ c, p: txPool(c), user, agent, store: recordingStore() });
    });
  };
  const list = (t: Ctx, user = t.user, agent = t.agent) =>
    withUserContext(t.p, user, (c) => listPins(c, agent));
  const pinned = (t: Ctx, user = t.user, agent = t.agent) =>
    withUserContext(t.p, user, (c) => pinnedFor(c, agent));

  it('pins a typed-in text untrusted and normalised; trusting it clears the taint', () =>
    run(async (t) => {
      const pin = await createPin(t.p, undefined, t.user, t.agent, typed('a\r\nb\u0007'));
      expect(pin).toMatchObject({ title: 'notes', sourcePath: '', chars: 3, trusted: false });
      expect(await pinned(t)).toEqual([{ title: 'notes', text: 'a\nb', tainted: true }]);
      await setPinTrusted(t.p, t.user, t.agent, pin.id, true);
      expect(await pinned(t)).toEqual([{ title: 'notes', text: 'a\nb', tainted: false }]);
      expect(await list(t)).toMatchObject({ usedChars: 3, maxChars: 48_000 });
    }));

  it('pins a text file from the user row key and reports it changed after a rewrite or delete', () =>
    run(async (t) => {
      const key = await seedFile(t.c, t.store, t.user, { path: 'docs/plan.md', body: 'v1' });
      const pin = await createPin(t.p, t.store, t.user, t.agent, { path: 'docs/plan.md' }, noPdf);
      expect(pin).toMatchObject({ title: 'plan.md', sourcePath: 'docs/plan.md', changed: false });
      expect(t.store.calls).toEqual([{ op: 'get', key }]);
      await rewrite(t.c, t.store, t.user, key, 'docs/plan.md', 'v2');
      expect((await list(t)).pins.map((p) => p.changed)).toEqual([true]);
      await rewrite(t.c, t.store, t.user, key, 'docs/plan.md', 'v1');
      expect((await list(t)).pins.map((p) => p.changed)).toEqual([false]);
      await removeFile(t.c, t.user, 'docs/plan.md');
      expect((await list(t)).pins.map((p) => p.changed)).toEqual([true]);
      expect(await pinned(t)).toEqual([{ title: 'plan.md', text: 'v1', tainted: true }]);
    }));

  it('reads a PDF only through the injected extractor', () =>
    run(async (t) => {
      const bytes = new TextEncoder().encode('%PDF-1.7 body');
      const seen: Uint8Array[] = [];
      const pdf = async (b: Uint8Array): Promise<PdfText> => {
        seen.push(b);
        return { text: '[page 1]\nquarterly plan', pages: 1 };
      };
      await seedFile(t.c, t.store, t.user, {
        path: 'a.pdf',
        body: bytes,
        contentType: 'application/pdf',
      });
      await createPin(t.p, t.store, t.user, t.agent, { path: 'a.pdf' }, pdf);
      expect(seen.map((b) => Buffer.from(b).toString())).toEqual(['%PDF-1.7 body']);
      expect((await pinned(t))[0]?.text).toBe('[page 1]\nquarterly plan');
      const encrypted = async (): Promise<PdfText> => 'encrypted';
      await seedFile(t.c, t.store, t.user, { path: 'b.pdf', body: bytes });
      const locked = createPin(t.p, t.store, t.user, t.agent, { path: 'b.pdf' }, encrypted);
      await refused(locked, 'pin_unreadable', Code.FailedPrecondition);
    }));

  it('refreshes in place: unchanged text keeps trust, changed text clears it', () =>
    run(async (t) => {
      const key = await seedFile(t.c, t.store, t.user, { path: 'n.txt', body: 'a\nb' });
      const pin = await createPin(t.p, t.store, t.user, t.agent, { path: 'n.txt' }, noPdf);
      await setPinTrusted(t.p, t.user, t.agent, pin.id, true);
      await rewrite(t.c, t.store, t.user, key, 'n.txt', 'a\r\nb');
      const same = await refreshPin(t.p, t.store, t.user, t.agent, pin.id, noPdf);
      expect(same).toMatchObject({ id: pin.id, trusted: true, changed: false });
      await rewrite(t.c, t.store, t.user, key, 'n.txt', 'a\nc');
      const changed = await refreshPin(t.p, t.store, t.user, t.agent, pin.id, noPdf);
      expect(changed).toMatchObject({ id: pin.id, trusted: false, changed: false });
      expect(await pinned(t)).toEqual([{ title: 'n.txt', text: 'a\nc', tainted: true }]);
      const typedPin = await createPin(t.p, undefined, t.user, t.agent, typed('x'));
      const noSource = refreshPin(t.p, t.store, t.user, t.agent, typedPin.id, noPdf);
      await refused(noSource, 'pin_source_missing', Code.NotFound);
    }));

  it('refuses each unusable source and stores nothing', () =>
    run(async (t) => {
      const create = (path: string, store: RecordingStore | undefined = t.store) =>
        createPin(t.p, store, t.user, t.agent, { path }, noPdf);
      await refused(create('none.txt'), 'pin_source_missing', Code.NotFound);
      const key = await seedFile(t.c, t.store, t.user, { path: 'gone.txt' });
      t.store.objects.delete(key);
      await refused(create('gone.txt'), 'pin_source_missing', Code.NotFound);
      const forbidden = recordingStore();
      forbidden.get = () => Promise.reject(new ObjectStoreError('denied', 403));
      await seedFile(t.c, t.store, t.user, { path: 'denied.txt' });
      await refused(create('denied.txt', forbidden), 'pin_source_missing', Code.NotFound);
      const noStore = createPin(t.p, undefined, t.user, t.agent, { path: 'denied.txt' }, noPdf);
      await refused(noStore, 'pin_unreadable', Code.FailedPrecondition);
      t.store.failGet = true;
      await refused(create('denied.txt'), 'object_store_unavailable', Code.Unavailable);
      t.store.failGet = false;
      const files: [string, string | Uint8Array][] = [
        ['bin.dat', new Uint8Array([104, 0, 105])],
        ['blank.txt', ' \n\t\n'],
        ['bad.txt', new Uint8Array([0xc3, 0x28])],
      ];
      for (const [path, body] of files) {
        await seedFile(t.c, t.store, t.user, {
          path,
          body,
          contentType: 'application/octet-stream',
        });
        await refused(create(path), 'pin_unreadable', Code.FailedPrecondition);
      }
      await seedFile(t.c, t.store, t.user, { path: 'long.txt', body: 'x'.repeat(24_001) });
      await refused(create('long.txt'), 'pin_too_large', Code.InvalidArgument);
      const before = t.store.calls.length;
      await seedFile(t.c, t.store, t.user, { path: 'huge.txt', size: 1_048_577 });
      await refused(create('huge.txt'), 'pin_too_large', Code.InvalidArgument);
      expect(t.store.calls.length).toBe(before);
      const tooLong = createPin(t.p, undefined, t.user, t.agent, typed('y'.repeat(24_001)));
      await refused(tooLong, 'pin_too_large', Code.InvalidArgument);
      expect((await list(t)).pins).toEqual([]);
    }));

  it('refuses uploads/, another agent folder and a key that is not the user own, without a fetch', () =>
    run(async (t) => {
      const other = unique();
      const keys = [`shared/${other}/${unique()}`, `shared/${t.user}/../${other}/${unique()}`];
      await seedFile(t.c, t.store, t.user, { path: 'theirs.txt', key: keys[0] });
      await seedFile(t.c, t.store, t.user, { path: 'dots.txt', key: keys[1] });
      await seedFile(t.c, t.store, t.user, { path: 'uploads/T1/a.txt' });
      await seedFile(t.c, t.store, t.user, { path: `agents/${unique()}/a.txt` });
      await seedFile(t.c, t.store, t.user, { path: `agents/${t.agent}/own.txt` });
      t.store.calls.length = 0;
      const create = (path: string) => createPin(t.p, t.store, t.user, t.agent, { path }, noPdf);
      for (const path of ['theirs.txt', 'dots.txt']) {
        await refused(create(path), 'pin_unreadable', Code.FailedPrecondition);
      }
      for (const path of ['uploads/T1/a.txt', `agents/${unique()}/a.txt`]) {
        await refused(create(path), 'pin_source_missing', Code.NotFound);
      }
      expect(t.store.calls).toEqual([]);
      expect(await create(`agents/${t.agent}/own.txt`)).toMatchObject({ title: 'own.txt' });
    }));

  it('keeps pins apart between users and between agents', () =>
    run(async (t) => {
      const [other, peer] = [unique(), unique()];
      const pin = await createPin(t.p, undefined, t.user, t.agent, typed('mine'));
      await seedFile(t.c, t.store, other, { path: 'secret.txt' });
      const viaOther = createPin(t.p, t.store, t.user, t.agent, { path: 'secret.txt' }, noPdf);
      await refused(viaOther, 'pin_source_missing', Code.NotFound);
      expect((await list(t, other)).pins).toEqual([]);
      expect((await list(t, t.user, peer)).pins).toEqual([]);
      expect(await pinned(t, other)).toEqual([]);
      expect(await pinned(t, t.user, peer)).toEqual([]);
      for (const [user, agent] of [
        [other, t.agent],
        [t.user, peer],
      ] as const) {
        const nf = (p: Promise<unknown>) => refused(p, 'pin_not_found', Code.NotFound);
        await nf(setPinTrusted(t.p, user, agent, pin.id, true));
        await nf(refreshPin(t.p, t.store, user, agent, pin.id, noPdf));
        await nf(deletePin(t.p, user, agent, pin.id));
      }
      expect(await pinned(t)).toEqual([{ title: 'notes', text: 'mine', tainted: true }]);
    }));

  it('removes every pin of an agent with the flag off, and only that agent', () =>
    run(async (t) => {
      const peer = unique();
      await createPin(t.p, undefined, t.user, t.agent, typed('one'));
      await createPin(t.p, undefined, t.user, peer, typed('two'));
      const off = pinsHandlers(t.p, settings(false), { store: t.store });
      await off.deleteAgentPins({ userId: t.user, agentId: t.agent }, api());
      expect((await list(t)).pins).toEqual([]);
      expect((await list(t, t.user, peer)).pins).toHaveLength(1);
    }));

  /** Holds the agent's pin lock while two creates start, then lets them race; returns both. */
  async function race(guard: pg.PoolClient, user: string, agent: string, chars: number) {
    await guard.query('BEGIN');
    await guard.query(PIN_LOCK_SQL, [agent]);
    const both = Promise.allSettled(
      [1, 2].map(() => createPin(pool, undefined, user, agent, typed('z'.repeat(chars)))),
    );
    let waiting = 0;
    for (let tries = 0; tries < 10_000 && waiting < 2; tries += 1) {
      waiting = (await guard.query<{ n: number }>(WAITING_SQL, [agent])).rows[0]?.n ?? 0;
    }
    await guard.query('COMMIT');
    // Both creates settle before any check, so the finally block deletes every pin they wrote.
    const results = await both;
    if (waiting < 2) throw new Error('the creates never waited for the pin lock');
    return results;
  }

  /** Two concurrent creates where only one fits: exactly one wins, the other is pin_limit. */
  const oneWins = (seeds: number[], chars: number) => {
    const [user, agent] = [unique(), unique()];
    return withGuard(pool, [user], async (guard) => {
      try {
        for (const n of seeds) await createPin(pool, undefined, user, agent, typed('s'.repeat(n)));
        const results = await race(guard, user, agent, chars);
        const lost = results.filter((r) => r.status === 'rejected');
        expect(lost).toHaveLength(1);
        expect(ConnectError.from(lost[0]?.reason).rawMessage).toBe('pin_limit');
        const pins = await withUserContext(pool, user, (c) => listPins(c, agent));
        expect(pins.pins).toHaveLength(seeds.length + 1);
      } finally {
        await withUserContext(pool, user, (c) =>
          c.query('DELETE FROM memory.agent_pin WHERE user_id = $1', [user]),
        );
      }
    });
  };

  it('lets exactly one of two concurrent creates take the last of five pins', () =>
    oneWins([10, 10, 10, 10], 10));

  it('lets exactly one of two concurrent creates take the last characters', () =>
    oneWins([24_000], 20_000));
});
