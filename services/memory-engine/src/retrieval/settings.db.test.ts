/**
 * The embedding setting and index status over real Postgres, read and written as a role with
 * exactly memory-engine's two privilege roles. Each test runs in one transaction that takes the
 * migration lock first and is always rolled back (inTx of retrieval-harness.ts); the store's own
 * transactions become savepoints of it. Skipped without DATABASE_URL.
 */
import { Code, ConnectError, createContextValues } from '@connectrpc/connect';
import type { HandlerContext } from '@connectrpc/connect';
import { peerSpiffeId, spiffeId } from '@magnet/service-kit';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { RetrievalSettings } from '../config.js';
import {
  asTenant,
  createEngineRole,
  ENGINE_ROLE,
  hasDb,
  inTx,
  openPool,
  seedChunk,
  unique,
} from './retrieval-harness.js';
import { getRetrieval, putEmbeddingSetting, settingsHandlers } from './settings.js';
import type { EmbeddingSettingMsg } from './settings.js';

const DEPLOYMENT = 'openai:embed-small';
const FILE_CHUNK_SQL = `INSERT INTO memory.index_chunk (id, user_id, source, source_id, chunk_no,
    scope, content, trust, source_version, source_at, source_path)
  VALUES ($1, $2, 'file', $3, 0, 'shared', 'x', 'trusted', 'v1', now(), 'notes/a.txt')`;
const QUEUE_SQL = `INSERT INTO memory.index_queue (user_id, source, source_id, attempts)
  VALUES ($1, 'memory', $2, $3)`;

/** The store's transaction statements, as savepoints of the test transaction. */
const NESTED: Record<string, string> = {
  BEGIN: 'SAVEPOINT settings_store',
  COMMIT: 'RELEASE SAVEPOINT settings_store',
  ROLLBACK: 'ROLLBACK TO SAVEPOINT settings_store',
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

const settings = (over: Partial<RetrievalSettings> = {}): RetrievalSettings => ({
  enabled: true,
  intervalMs: 0,
  embeddingModel: { provider: 'openai', model: 'embed-small' },
  gatewayUrl: 'http://gateway',
  ...over,
});

const setting = (over: Partial<EmbeddingSettingMsg> = {}): EmbeddingSettingMsg => ({
  embeddings: 'default',
  provider: '',
  model: '',
  version: 0,
  ...over,
});

const errorOf = (p: Promise<unknown>): Promise<ConnectError> =>
  p.then(
    () => {
      throw new Error('expected a rejection');
    },
    (e: unknown) => ConnectError.from(e),
  );

describe.skipIf(!hasDb)('retrieval settings (requires DATABASE_URL)', () => {
  let pool: pg.Pool;
  beforeAll(() => {
    pool = openPool();
  });
  afterAll(async () => {
    await pool.end();
  });

  /** Runs `fn` with a fresh user, the engine role created and a pool over the test transaction. */
  const run = (fn: (c: pg.PoolClient, p: pg.Pool, user: string) => Promise<void>) => {
    const user = unique();
    return inTx(pool, user, async (c) => {
      await createEngineRole(c);
      await fn(c, txPool(c), user);
    });
  };

  it('reads off with version 0 and no effective model until the user puts default', () =>
    run(async (_c, p, user) => {
      const before = await getRetrieval(p, user, settings());
      expect(before).toMatchObject({
        enabled: true,
        setting: setting({ embeddings: 'off' }),
        deploymentModel: DEPLOYMENT,
        effectiveModel: '',
      });
      expect(await putEmbeddingSetting(p, user, setting(), 0)).toEqual(setting({ version: 1 }));
      const after = await getRetrieval(p, user, settings());
      expect(after).toMatchObject({ setting: setting({ version: 1 }), effectiveModel: DEPLOYMENT });
      const noGateway = await getRetrieval(p, user, settings({ gatewayUrl: undefined }));
      expect(noGateway.effectiveModel).toBe('');
    }));

  it('counts per source, pending and embedded for the user alone', () =>
    run(async (c, p, user) => {
      const other = unique();
      for (const owner of [user, other]) {
        await asTenant(c, owner);
        const memory = await seedChunk(c, owner, { source: 'memory' });
        await seedChunk(c, owner, { source: 'memory', sourceId: memory, chunkNo: 1 });
        await seedChunk(c, owner, { source: 'memory', vector: [1, 0], model: DEPLOYMENT });
        await seedChunk(c, owner, { source: 'turn', vector: [1, 0], model: 'openai:older' });
        await seedChunk(c, owner, { source: 'skill' });
        await c.query(FILE_CHUNK_SQL, [unique(), owner, unique()]);
        for (const attempts of [0, 4, 5]) await c.query(QUEUE_SQL, [owner, unique(), attempts]);
      }
      await asTenant(c, user);
      await seedChunk(c, user, { source: 'skill' });
      await putEmbeddingSetting(p, user, setting(), 0);
      expect(await getRetrieval(p, user, settings())).toMatchObject({
        indexed: { memory: 2, history: 1, files: 1, skills: 2 },
        pending: 2,
        embedded: 1,
      });
    }));

  it('refuses a stale version with Aborted version_conflict', () =>
    run(async (_c, p, user) => {
      await putEmbeddingSetting(p, user, setting(), 0);
      const again = await errorOf(putEmbeddingSetting(p, user, setting(), 0));
      expect([again.code, again.rawMessage]).toEqual([Code.Aborted, 'version_conflict']);
      const custom = setting({ embeddings: 'custom', provider: 'openrouter', model: 'm' });
      expect(await putEmbeddingSetting(p, user, custom, 1)).toEqual({ ...custom, version: 2 });
      const stale = await errorOf(putEmbeddingSetting(p, user, setting(), 1));
      expect(stale.code).toBe(Code.Aborted);
      expect((await getRetrieval(p, user, settings())).setting).toEqual({ ...custom, version: 2 });
    }));

  it('refuses custom without a provider, an unknown provider and a long model', () =>
    run(async (_c, p, user) => {
      for (const bad of [
        setting({ embeddings: 'custom', model: 'm' }),
        setting({ embeddings: 'custom', provider: 'elsewhere', model: 'm' }),
        setting({ embeddings: 'custom', provider: 'openai', model: 'm'.repeat(201) }),
      ]) {
        const err = await errorOf(putEmbeddingSetting(p, user, bad, 0));
        expect(err.code).toBe(Code.InvalidArgument);
      }
      expect((await getRetrieval(p, user, settings())).setting.version).toBe(0);
    }));

  it('answers retrieval_off and stores nothing while the flag is off', () =>
    run(async (_c, p, user) => {
      const ctx = {
        values: createContextValues().set(peerSpiffeId, spiffeId('platform-api')),
      } as HandlerContext;
      const off = settingsHandlers(p, settings({ enabled: false }));
      const req = { userId: user, setting: setting(), expectedVersion: 0 };
      const err = await errorOf(off.putEmbeddingSetting(req, ctx));
      expect([err.code, err.rawMessage]).toEqual([Code.FailedPrecondition, 'retrieval_off']);
      expect((await getRetrieval(p, user, settings())).setting.version).toBe(0);
    }));
});
