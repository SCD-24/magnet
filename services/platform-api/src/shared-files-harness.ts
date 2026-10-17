/**
 * Test harness for the shared-files API: real Postgres (pool running as `platform_api_files`,
 * an in-memory object store) behind the real routes and stream hub. Needs a migrated Postgres.
 */
import { Readable } from 'node:stream';
import { createPool } from '@magnet/db';
import { createLogger, startHttpServer } from '@magnet/service-kit';
import type { HttpServer } from '@magnet/service-kit';
import type pg from 'pg';
import { ulid } from 'ulid';
import type { SharedFilesStore } from './s3-store.js';
import { createRoutes } from './routes.js';
import { createStream } from './stream.js';
import type { Stream } from './stream.js';
import { stubAgents, stubDirectory, stubVerifier } from './test-helpers.js';

/** In-memory object store that records what is kept. */
export interface MemoryStore extends SharedFilesStore {
  objects: Map<string, Buffer>;
}

/** Build an in-memory {@link SharedFilesStore}. */
export function memoryStore(): MemoryStore {
  const objects = new Map<string, Buffer>();
  return {
    objects,
    put(key, body) {
      objects.set(key, Buffer.from(body));
      return Promise.resolve();
    },
    delete(key) {
      objects.delete(key);
      return Promise.resolve();
    },
    get(key) {
      const body = objects.get(key);
      return body === undefined
        ? Promise.reject(new Error('no such object'))
        : Promise.resolve(Readable.from([body]));
    },
  };
}

/** A running API + stream over real Postgres. */
export interface Harness {
  /** `http://127.0.0.1:<port>`. */
  base: string;
  /** `ws://127.0.0.1:<port>/v1/stream`. */
  wsUrl: string;
  store: MemoryStore;
  /** Pool for seeding and reading rows as the (privileged) migrator. */
  admin: pg.Pool;
  userA: string;
  userB: string;
  close(): Promise<void>;
}

/**
 * Start the shared-files API and stream hub.
 * @param databaseUrl - migrated Postgres connection string.
 * @param quotaBytes - per-user quota.
 */
export async function startHarness(databaseUrl: string, quotaBytes: number): Promise<Harness> {
  const userA = ulid();
  const userB = ulid();
  const admin = createPool(databaseUrl);
  const files = createPool(databaseUrl);
  files.on('connect', (c) => void c.query('SET ROLE platform_api_files'));
  const reader = createPool(databaseUrl);
  reader.on('connect', (c) => void c.query('SET ROLE platform_api_reader'));
  const store = memoryStore();
  const verifier = stubVerifier;
  const userDirectory = stubDirectory({ a: userA, b: userB });
  const logger = createLogger('test', 'silent');
  const stream: Stream = createStream({
    verifier,
    userDirectory,
    pool: reader,
    logger,
    databaseUrl,
  });
  const handler = createRoutes({
    verifier,
    userDirectory,
    agents: stubAgents(() => ({})),
    pool: reader,
    webOrigin: 'https://app.example',
    sharedFiles: { pool: files, store, quotaBytes },
  });
  const server: HttpServer = await startHttpServer({
    service: 'platform-api',
    port: 0,
    host: '127.0.0.1',
    logger,
    handler,
    onUpgrade: stream.onUpgrade,
  });
  return {
    base: `http://127.0.0.1:${server.port}`,
    wsUrl: `ws://127.0.0.1:${server.port}/v1/stream`,
    store,
    admin,
    userA,
    userB,
    async close() {
      await stream.close();
      await server.close();
      await Promise.all([admin.end(), files.end(), reader.end()]);
    },
  };
}
