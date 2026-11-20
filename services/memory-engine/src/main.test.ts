import { createClient } from '@connectrpc/connect';
import type { ConnectRouter } from '@connectrpc/connect';
import { createGrpcTransport } from '@connectrpc/connect-node';
import { Retrieval } from '@magnet/guard-proto';
import { createLogger } from '@magnet/service-kit';
import type pg from 'pg';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { indexRun, registerRoutes, start } from './main.js';
import { embedPending } from './retrieval/embed-pass.js';
import { runIndexer } from './retrieval/index-run.js';
import type { IndexRunDeps } from './retrieval/index-run.js';

vi.mock('./retrieval/index-run.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./retrieval/index-run.js')>()),
  runIndexer: vi.fn(),
}));
vi.mock('./retrieval/embed-pass.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./retrieval/embed-pass.js')>()),
  embedPending: vi.fn(),
}));

const BASE = {
  PORT: 0,
  GRPC_PORT: 0,
  LOG_LEVEL: 'silent',
  BRAIN_JOB_INTERVAL_MS: 0,
  NATIVE_DEVELOPMENT: false,
  RETRIEVAL_INDEX_INTERVAL_MS: 0,
  RETRIEVAL_EMBEDDING_MODEL: '',
};

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('memory-engine', () => {
  it('serves /healthz and 404s unknown paths', async () => {
    const handle = await start(BASE);
    try {
      const ok = await fetch(`http://127.0.0.1:${handle.port}/healthz`);
      expect(ok.status).toBe(200);
      expect(await ok.json()).toEqual({ status: 'ok', service: 'memory-engine' });
      const missing = await fetch(`http://127.0.0.1:${handle.port}/nope`);
      expect(missing.status).toBe(404);
    } finally {
      await handle.close();
    }
  });

  it('starts with the flag off and no MODEL_GATEWAY_URL, and Retrieval answers unavailable', async () => {
    vi.stubEnv('MAGNET_INSECURE_DEV_AUTH', '1');
    // No query reaches this database: the loops are off and Retrieval answers before any read.
    const handle = await start({ ...BASE, DATABASE_URL: 'postgres://127.0.0.1:1/unused' });
    try {
      const baseUrl = `http://127.0.0.1:${String(handle.grpcPort)}`;
      const client = createClient(Retrieval, createGrpcTransport({ baseUrl }));
      expect(await client.search({})).toMatchObject({ unavailable: true, hits: [] });
    } finally {
      await handle.close();
    }
  });
});

describe('indexRun', () => {
  it('runs the indexer with the embed pass as its afterUser hook', async () => {
    const pool = {} as pg.Pool;
    const logger = createLogger('memory-engine-test', 'silent');
    const retrieval = {
      enabled: true,
      intervalMs: 1,
      embeddingModel: undefined,
      gatewayUrl: undefined,
    };
    vi.mocked(runIndexer).mockImplementation(async (_pool, deps: IndexRunDeps) => {
      await deps.afterUser?.('user-1');
      return { users: 1, failed: 0, skipped: 0 };
    });
    await indexRun(pool, logger, { retrieval, embedder: undefined })();
    expect(runIndexer).toHaveBeenCalledWith(pool, expect.objectContaining({ logger }));
    expect(embedPending).toHaveBeenCalledWith(pool, 'user-1', {
      retrieval,
      embedder: undefined,
      logger,
    });
  });
});

describe('registerRoutes', () => {
  it('registers KnowledgeAdmin next to the five other services', () => {
    const names: string[] = [];
    const router = {
      service: (desc: { typeName: string }) => names.push(desc.typeName),
    } as unknown as ConnectRouter;
    const logger = createLogger('memory-engine-test', 'silent');
    const retrieval = {
      enabled: false,
      intervalMs: 0,
      embeddingModel: undefined,
      gatewayUrl: undefined,
    };
    registerRoutes({} as pg.Pool, logger, { retrieval, embedder: undefined })(router);
    expect(names.sort()).toEqual([
      'platform.v1.BrainAdmin',
      'platform.v1.BrainLookup',
      'platform.v1.KnowledgeAdmin',
      'platform.v1.MemoryAdmin',
      'platform.v1.MemoryContext',
      'platform.v1.Retrieval',
    ]);
  });
});
