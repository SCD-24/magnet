/**
 * embedPending over real Postgres RLS, on a pool running as memory_engine_writer (the deployed
 * login inherits it). The pass opens its own transactions, so rows are committed; every test
 * transaction takes the migration lock first, and each case deletes its users' rows in a finally
 * block. Needs a migrated Postgres (`DATABASE_URL`, a non-superuser login so RLS applies);
 * skipped cleanly without it.
 */
import { EMBED_BATCH } from '@magnet/api-contract/retrieval';
import { createPool, migrate } from '@magnet/db';
import { createLogger } from '@magnet/service-kit';
import type pg from 'pg';
import { ulid } from 'ulid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { configSchema, retrievalSettings } from '../config.js';
import type { EmbedModel, EmbedResult, Embedder } from './embed-client.js';
import { embedPending } from './embed-pass.js';

const databaseUrl = process.env.DATABASE_URL;
/** MIGRATION_LOCK_KEY of packages/db/src/migrate.ts. */
const MIGRATION_LOCK_KEY = 7_421_001;
const WRITER = 'memory_engine_writer';
const DEPLOYMENT = 'openrouter:vendor/embed:v1';
const CUSTOM = { provider: 'openrouter', model: 'vendor/other-embed' };
const retrieval = retrievalSettings(configSchema.parse({ RETRIEVAL_EMBEDDING_MODEL: DEPLOYMENT }));
const logger = createLogger('memory-engine-embed-test', 'silent');
const BASE = Date.parse('2026-01-01T00:00:00Z');

const CHUNK_SQL = `INSERT INTO memory.index_chunk
    (id, user_id, source, source_id, chunk_no, scope, content, trust, source_version, source_at)
  VALUES ($1, $2, 'memory', $3, $4, 'private', $5, 'trusted', $6, $7)`;
const SETTING_SQL = `INSERT INTO memory.retrieval_setting (user_id, embeddings, provider, model)
  VALUES ($1, $2, $3, $4)
  ON CONFLICT (user_id) DO UPDATE
    SET embeddings = EXCLUDED.embeddings, provider = EXCLUDED.provider, model = EXCLUDED.model`;
const ROWS_SQL = `SELECT id, source_id, content, embedding::text AS embedding, embedding_model
  FROM memory.index_chunk WHERE user_id = $1 ORDER BY source_at DESC, id`;

interface Row {
  id: string;
  source_id: string;
  content: string;
  embedding: string | null;
  embedding_model: string | null;
}
interface Call {
  userId: string;
  model: EmbedModel;
  inputs: string[];
}
interface FakeOptions {
  reply?: (call: Call) => EmbedResult;
  during?: (call: Call) => Promise<void>;
}

/** A fake embedder: records each call; the vector of a text is [length, 1, 0]. */
function fakeEmbedder(options: FakeOptions = {}) {
  const calls: Call[] = [];
  const embedder: Embedder = {
    async embed(userId, model, inputs) {
      const call = { userId, model: { provider: model.provider, model: model.model }, inputs };
      calls.push(call);
      await options.during?.(call);
      return options.reply?.(call) ?? { kind: 'ok', vectors: inputs.map((t) => [t.length, 1, 0]) };
    },
  };
  return { embedder, calls };
}

describe.skipIf(databaseUrl === undefined)('embedPending (requires DATABASE_URL)', () => {
  let admin: pg.Pool;
  let writer: pg.Pool;

  beforeAll(async () => {
    await migrate(databaseUrl ?? '');
    admin = createPool(databaseUrl ?? '');
    writer = createPool(databaseUrl ?? '');
    writer.on('connect', (c) => void c.query(`SET ROLE ${WRITER}`));
  });

  afterAll(async () => {
    await writer.end();
    await admin.end();
  });

  /** Begins a transaction as WRITER for `user`, after taking the migration lock. */
  async function begin(c: pg.PoolClient, user: string): Promise<void> {
    await c.query('BEGIN');
    await c.query('SELECT pg_advisory_xact_lock($1)', [MIGRATION_LOCK_KEY]);
    await c.query("SELECT set_config('app.user_id', $1, true)", [user]);
    await c.query(`SET LOCAL ROLE ${WRITER}`);
  }

  /** Runs `fn` as WRITER for `user` in a committed transaction that took the migration lock first. */
  async function tx<T>(user: string, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
    const c = await admin.connect();
    try {
      await begin(c, user);
      const out = await fn(c);
      await c.query('COMMIT');
      return out;
    } catch (err) {
      await c.query('ROLLBACK');
      throw err;
    } finally {
      c.release();
    }
  }

  /** Runs `fn` with fresh users and deletes their rows afterwards, whatever happens. */
  async function withUsers(n: number, fn: (users: string[]) => Promise<void>): Promise<void> {
    const users = Array.from({ length: n }, () => ulid());
    try {
      await fn(users);
    } finally {
      for (const user of users) {
        await tx(user, async (c) => {
          for (const table of ['index_chunk', 'index_state', 'retrieval_setting']) {
            await c.query(`DELETE FROM memory.${table} WHERE user_id = $1`, [user]);
          }
        });
      }
    }
  }

  /** Sets the user's embedding mode ('custom' names CUSTOM). */
  const setMode = (user: string, mode: 'default' | 'off' | 'custom') =>
    tx(user, (c) =>
      c.query(SETTING_SQL, [
        user,
        mode,
        ...(mode === 'custom' ? [CUSTOM.provider, CUSTOM.model] : [null, null]),
      ]),
    );

  /** Seeds an indexed user with `n` chunks: chunk i is `<tag>-<i>`, newer for a higher i. */
  async function seed(user: string, n: number, tag = 'text'): Promise<string[]> {
    const ids = Array.from({ length: n }, () => ulid());
    await tx(user, async (c) => {
      await c.query('INSERT INTO memory.index_state (user_id) VALUES ($1)', [user]);
      for (const [i, id] of ids.entries()) {
        const at = new Date(BASE + i * 1000);
        await c.query(CHUNK_SQL, [id, user, `src-${i}`, 0, `${tag}-${i}`, 'v1', at]);
      }
    });
    return ids;
  }

  const rows = (user: string) => tx(user, async (c) => (await c.query<Row>(ROWS_SQL, [user])).rows);
  const marker = (user: string) =>
    tx(user, async (c) => {
      const res = await c.query(
        'SELECT embedding_model FROM memory.index_state WHERE user_id = $1',
        [user],
      );
      return res.rows[0]?.embedding_model as string | null;
    });
  const pass = (user: string, embedder: Embedder | undefined) =>
    embedPending(writer, user, { retrieval, embedder, logger });

  it('gives pending chunks vectors of the wanted model, newest first, calling outside any transaction', async () => {
    await withUsers(1, async ([user]) => {
      await seed(user!, 2);
      await setMode(user!, 'default');
      const fake = fakeEmbedder({
        during: async () => expect(writer.totalCount - writer.idleCount).toBe(0),
      });
      expect(await pass(user!, fake.embedder)).toEqual({ embedded: 2, cleared: 0 });
      expect(fake.calls).toEqual([
        {
          userId: user,
          model: { provider: 'openrouter', model: 'vendor/embed:v1' },
          inputs: ['text-1', 'text-0'],
        },
      ]);
      expect((await rows(user!)).map((r) => [r.embedding, r.embedding_model])).toEqual([
        ['[6,1,0]', DEPLOYMENT],
        ['[6,1,0]', DEPLOYMENT],
      ]);
      expect(await marker(user!)).toBe(DEPLOYMENT);
    });
  });

  it('skips a chunk whose source_version changed during the call; the next run embeds it', async () => {
    await withUsers(1, async ([user]) => {
      const [old] = await seed(user!, 2);
      await setMode(user!, 'default');
      const rewrite = (c: pg.PoolClient) =>
        c.query(
          "UPDATE memory.index_chunk SET content = 'changed', source_version = 'v2' WHERE id = $1",
          [old],
        );
      const fake = fakeEmbedder({ during: async () => void (await tx(user!, rewrite)) });
      expect((await pass(user!, fake.embedder)).embedded).toBe(1);
      const changed = (await rows(user!)).find((r) => r.id === old);
      expect(changed).toMatchObject({ content: 'changed', embedding: null, embedding_model: null });
      const next = fakeEmbedder();
      await pass(user!, next.embedder);
      expect(next.calls.map((c) => c.inputs)).toEqual([['changed']]);
    });
  });

  it('writes by chunk id: a chunk rewritten under a new id during the call gets no stale vector', async () => {
    await withUsers(1, async ([user]) => {
      const [only] = await seed(user!, 1);
      await setMode(user!, 'default');
      const replaced = ulid();
      const rewrite = async (c: pg.PoolClient) => {
        await c.query('DELETE FROM memory.index_chunk WHERE id = $1', [only]);
        await c.query(CHUNK_SQL, [replaced, user, 'src-0', 0, 'rewritten', 'v1', new Date(BASE)]);
      };
      const fake = fakeEmbedder({ during: () => tx(user!, rewrite) });
      expect((await pass(user!, fake.embedder)).embedded).toBe(0);
      expect(await rows(user!)).toEqual([
        {
          id: replaced,
          source_id: 'src-0',
          content: 'rewritten',
          embedding: null,
          embedding_model: null,
        },
      ]);
    });
  });

  it('does not send a chunk deleted or rewritten after the batch was read', async () => {
    await withUsers(1, async ([user]) => {
      const [gone, moved] = await seed(user!, EMBED_BATCH + 2);
      await setMode(user!, 'default');
      const change = async (c: pg.PoolClient) => {
        await c.query('DELETE FROM memory.index_chunk WHERE id = $1', [gone]);
        await c.query("UPDATE memory.index_chunk SET source_version = 'v2' WHERE id = $1", [moved]);
      };
      let first = true;
      const during = async () => {
        if (first) await tx(user!, change);
        first = false;
      };
      const fake = fakeEmbedder({ during });
      expect((await pass(user!, fake.embedder)).embedded).toBe(EMBED_BATCH);
      const sent = fake.calls.flatMap((c) => c.inputs);
      expect(sent).not.toContain('text-0');
      expect(sent).not.toContain('text-1');
      expect(fake.calls).toHaveLength(1);
    });
  });

  it('re-embeds the whole index after a model change and records the new model', async () => {
    await withUsers(1, async ([user]) => {
      await seed(user!, 2);
      await setMode(user!, 'default');
      await pass(user!, fakeEmbedder().embedder);
      await setMode(user!, 'custom');
      const fake = fakeEmbedder();
      expect((await pass(user!, fake.embedder)).embedded).toBe(2);
      expect(fake.calls.map((c) => c.model)).toEqual([CUSTOM]);
      const name = `${CUSTOM.provider}:${CUSTOM.model}`;
      expect((await rows(user!)).map((r) => r.embedding_model)).toEqual([name, name]);
      expect(await marker(user!)).toBe(name);
    });
  });

  it("clears the user's vectors when embeddings are switched off, sending nothing", async () => {
    await withUsers(1, async ([user]) => {
      await seed(user!, 2);
      await setMode(user!, 'default');
      await pass(user!, fakeEmbedder().embedder);
      await setMode(user!, 'off');
      const fake = fakeEmbedder();
      expect(await pass(user!, fake.embedder)).toEqual({ embedded: 0, cleared: 2 });
      expect(fake.calls).toHaveLength(0);
      expect((await rows(user!)).map((r) => [r.embedding, r.embedding_model])).toEqual([
        [null, null],
        [null, null],
      ]);
      expect(await marker(user!)).toBeNull();
    });
  });

  it('stops the run on unsupported and leaves every chunk pending', async () => {
    await withUsers(1, async ([user]) => {
      await seed(user!, EMBED_BATCH + 1);
      await setMode(user!, 'default');
      const fake = fakeEmbedder({ reply: () => ({ kind: 'unsupported' }) });
      expect(await pass(user!, fake.embedder)).toEqual({
        embedded: 0,
        cleared: 0,
        stopped: 'unsupported',
      });
      expect(fake.calls).toHaveLength(1);
      expect((await rows(user!)).every((r) => r.embedding_model === null)).toBe(true);
    });
  });

  it("never reads another user's chunks", async () => {
    await withUsers(2, async ([userA, userB]) => {
      await seed(userA!, 1, 'mine');
      await seed(userB!, 1, 'theirs');
      await setMode(userA!, 'default');
      await setMode(userB!, 'default');
      const fake = fakeEmbedder();
      await pass(userA!, fake.embedder);
      expect(fake.calls.flatMap((c) => c.inputs)).toEqual(['mine-0']);
      expect((await rows(userB!)).map((r) => r.embedding_model)).toEqual([null]);
    });
  });

  it('sends nothing for a user without a setting row, although the deployment has a model', async () => {
    await withUsers(1, async ([user]) => {
      await seed(user!, 2);
      const fake = fakeEmbedder();
      expect(await pass(user!, fake.embedder)).toEqual({ embedded: 0, cleared: 0 });
      expect(fake.calls).toHaveLength(0);
      expect(await marker(user!)).toBeNull();
    });
  });

  it('sends nothing and keeps chunks pending without an embedder (no gateway URL)', async () => {
    await withUsers(1, async ([user]) => {
      await seed(user!, 1);
      await setMode(user!, 'default');
      expect(await pass(user!, undefined)).toEqual({ embedded: 0, cleared: 0 });
      expect((await rows(user!)).map((r) => r.embedding_model)).toEqual([null]);
    });
  });

  it('gives way to a held lock: the run ends with lock_timeout and sends nothing', async () => {
    await withUsers(1, async ([user]) => {
      await seed(user!, 1);
      await setMode(user!, 'default');
      const holder = await admin.connect();
      try {
        await begin(holder, user!);
        await holder.query('SELECT 1 FROM memory.index_state WHERE user_id = $1 FOR UPDATE', [
          user,
        ]);
        const fake = fakeEmbedder();
        expect((await pass(user!, fake.embedder)).stopped).toBe('lock_timeout');
        expect(fake.calls).toHaveLength(0);
      } finally {
        await holder.query('ROLLBACK');
        holder.release();
      }
    });
  });
});
