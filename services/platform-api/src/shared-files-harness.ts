/**
 * Test harness for the shared-files API: real Postgres (pool running as `platform_api_files`)
 * behind the real routes and stream hub. The object store is either in memory or a real S3/MinIO
 * endpoint (`store: 's3'`, configured by `SHARED_FILES_S3_*`). Needs a migrated Postgres.
 */
import { exec } from 'node:child_process';
import type { Client } from '@connectrpc/connect';
import type { Computer } from '@magnet/guard-proto';
import { readFileSync } from 'node:fs';
import { Readable } from 'node:stream';
import { promisify } from 'node:util';
import {
  ObjectStoreError,
  SHARED_BUCKET,
  createPool,
  sha256Hex,
  signRequest,
  type SharedFilesStore,
} from '@magnet/db';
import { createLogger, startHttpServer } from '@magnet/service-kit';
import type { HttpServer } from '@magnet/service-kit';
import type pg from 'pg';
import { ulid } from 'ulid';
import { createRoutes } from './routes.js';
import type { SharedFilesService } from './shared-files.js';
import { buildSharedFilesService } from './shared-files-service.js';
import type { SharedFilesSettings } from './shared-files-service.js';
import { createStream } from './stream.js';
import type { Stream } from './stream.js';
import { stubAgents, stubDirectory, stubVerifier } from './test-helpers.js';

const run = promisify(exec);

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

/** Environment variables that locate the S3/MinIO endpoint the real-store tests use. */
export const S3_ENV_VARS = [
  'SHARED_FILES_S3_ENDPOINT',
  'SHARED_FILES_S3_ACCESS_KEY',
  'SHARED_FILES_S3_SECRET_KEY',
] as const;

/** Whether the run must fail, not skip, when a service is missing (see `vitest.shared.ts`). */
export const integrationRequired = (): boolean =>
  process.env['REQUIRE_INTEGRATION_SERVICES'] === '1';

/** Connection settings of the real object store, or undefined while any variable is unset. */
export function s3Env(): SharedFilesSettings | undefined {
  const { SHARED_FILES_S3_ENDPOINT: endpoint } = process.env;
  const { SHARED_FILES_S3_ACCESS_KEY: accessKey, SHARED_FILES_S3_SECRET_KEY: secretKey } =
    process.env;
  return endpoint && accessKey && secretKey ? { endpoint, accessKey, secretKey } : undefined;
}

/** Stops and resumes the object store process, to prove requests fail instead of hanging. */
export interface ObjectStorePause {
  pause(): Promise<void>;
  resume(): Promise<void>;
}

/**
 * How the tests pause the object store. `SHARED_FILES_S3_PAUSE_COMMAND` and
 * `SHARED_FILES_S3_RESUME_COMMAND` (shell commands, e.g. `docker pause minio` /
 * `docker unpause minio` in CI) win; else `SHARED_FILES_S3_PID_FILE` names a file holding the
 * MinIO pid, which gets SIGSTOP / SIGCONT.
 * @returns the hook, or undefined when none is configured.
 */
export function objectStorePause(): ObjectStorePause | undefined {
  const { SHARED_FILES_S3_PAUSE_COMMAND: pauseCmd, SHARED_FILES_S3_RESUME_COMMAND: resumeCmd } =
    process.env;
  if (pauseCmd && resumeCmd) {
    return {
      pause: async () => void (await run(pauseCmd)),
      resume: async () => void (await run(resumeCmd)),
    };
  }
  const pidFile = process.env['SHARED_FILES_S3_PID_FILE'];
  if (!pidFile) return undefined;
  const signal = (sig: NodeJS.Signals) => () => {
    process.kill(Number(readFileSync(pidFile, 'utf8').trim()), sig);
    return Promise.resolve();
  };
  return { pause: signal('SIGSTOP'), resume: signal('SIGCONT') };
}

/** Failures the harness injects between the API and its object store. */
export interface StoreFaults {
  /** Reject uploads (as an object store outage would). */
  failPut: boolean;
  /** Reject downloads. */
  failGet: boolean;
  /** Reject deletes. */
  failDelete: boolean;
  /** Runs after an upload succeeded, before the API continues (e.g. to break the database). */
  afterPut: ((key: string) => Promise<void>) | undefined;
}

function faultyStore(base: SharedFilesStore, faults: StoreFaults): SharedFilesStore {
  const outage = (what: string) => new ObjectStoreError(`injected ${what} failure`);
  return {
    async put(key, body, contentType) {
      if (faults.failPut) throw outage('put');
      await base.put(key, body, contentType);
      await faults.afterPut?.(key);
    },
    delete(key) {
      return faults.failDelete ? Promise.reject(outage('delete')) : base.delete(key);
    },
    get(key) {
      return faults.failGet ? Promise.reject(outage('get')) : base.get(key);
    },
  };
}

/** A running API + stream over real Postgres. */
export interface Harness<S extends SharedFilesStore = MemoryStore> {
  /** `http://127.0.0.1:<port>`. */
  base: string;
  /** `ws://127.0.0.1:<port>/v1/stream`. */
  wsUrl: string;
  /** The object store behind the API (without the injected faults). */
  store: S;
  /** The object store as the API sees it: `store` with {@link Harness.faults} applied. */
  apiStore: SharedFilesStore;
  /** Switches for failures between the API and its object store. */
  faults: StoreFaults;
  /** Pool for seeding and reading rows as the (privileged) migrator. */
  admin: pg.Pool;
  /** Pool running as `platform_api_files` (what the API itself uses). */
  files: pg.Pool;
  /** Pool running as `computer_service` (what agents write through). */
  agents: pg.Pool;
  /** Object keys the API reported as orphaned (failed removal after a committed change). */
  orphans: { key: string; error: unknown }[];
  userA: string;
  userB: string;
  close(): Promise<void>;
}

/** Options of {@link startHarness}. */
export interface HarnessOptions {
  /** Object store behind the API; default `memory`. `s3` needs {@link s3Env}. */
  store?: 'memory' | 's3';
  /** Object-store request timeout (ms) for the `s3` store. */
  requestTimeoutMs?: number;
  /** Computer Runtime client the API is wired with (tests pass a recording stub). */
  computer?: Client<typeof Computer>;
}

function poolAs(databaseUrl: string, role: string): pg.Pool {
  const pool = createPool(databaseUrl);
  pool.on('connect', (c) => void c.query(`SET ROLE ${role}`));
  return pool;
}

/** Path-style request to the real bucket with the endpoint's root credentials. */
export type ObjectRequest = (method: string, key: string) => Promise<Response>;

function rootRequester(settings: SharedFilesSettings): ObjectRequest {
  const empty = sha256Hex('');
  return (method, key) => {
    const path = `/${SHARED_BUCKET}/${key}`;
    const headers = signRequest(settings, method, path, empty, new Date());
    return fetch(`${settings.endpoint.replace(/\/+$/, '')}${path}`, { method, headers });
  };
}

/** Harness over a real object store: adds root-credential access to the bucket. */
export interface S3Harness extends Harness<SharedFilesStore> {
  /** Signed request to the bucket as the endpoint's root user (HEAD/GET/DELETE of one key). */
  object: ObjectRequest;
  /** Settings the API's object store was built from. */
  settings: SharedFilesSettings;
}

/**
 * Start the shared-files API and stream hub over an in-memory object store.
 * @param databaseUrl - migrated Postgres connection string.
 * @param quotaBytes - per-user quota.
 */
export async function startHarness(databaseUrl: string, quotaBytes: number): Promise<Harness>;
/**
 * Start the shared-files API and stream hub over the real S3/MinIO object store.
 * @param databaseUrl - migrated Postgres connection string.
 * @param quotaBytes - per-user quota.
 * @param options - `store: 's3'`.
 */
export async function startHarness(
  databaseUrl: string,
  quotaBytes: number,
  options: HarnessOptions & { store: 's3' },
): Promise<S3Harness>;
export async function startHarness(
  databaseUrl: string,
  quotaBytes: number,
  options: HarnessOptions = {},
): Promise<Harness | S3Harness> {
  const userA = ulid();
  const userB = ulid();
  const logger = createLogger('test', 'silent');
  const orphans: Harness['orphans'] = [];
  // A distinct application_name lets a test find this harness's own connections.
  const filesUrl = new URL(databaseUrl);
  filesUrl.searchParams.set('application_name', `shared-files-${userA}`);
  // Likewise the stream hub's LISTEN connection, so a test can wait for its own LISTEN.
  const streamUrl = new URL(databaseUrl);
  streamUrl.searchParams.set('application_name', `shared-files-stream-${userA}`);
  const admin = createPool(databaseUrl);
  const agents = poolAs(databaseUrl, 'computer_service');
  const reader = poolAs(databaseUrl, 'platform_api_reader');
  const faults: StoreFaults = {
    failPut: false,
    failGet: false,
    failDelete: false,
    afterPut: undefined,
  };
  let files: pg.Pool;
  let store: SharedFilesStore;
  let sharedFiles: SharedFilesService;
  let settings: SharedFilesSettings | undefined;
  if (options.store === 's3') {
    const env = s3Env();
    if (env === undefined) throw new Error(`${S3_ENV_VARS.join(', ')} must be set`);
    settings = { ...env, quotaBytes, requestTimeoutMs: options.requestTimeoutMs };
    const svc = buildSharedFilesService(filesUrl.toString(), settings, logger);
    files = svc.pool;
    store = svc.store;
    sharedFiles = {
      ...svc,
      store: faultyStore(store, faults),
      onOrphan: (key, error) => orphans.push({ key, error }),
    };
  } else {
    files = poolAs(filesUrl.toString(), 'platform_api_files');
    store = memoryStore();
    sharedFiles = { pool: files, store: faultyStore(store, faults), quotaBytes };
  }
  const verifier = stubVerifier;
  const userDirectory = stubDirectory({ a: userA, b: userB });
  const stream: Stream = createStream({
    verifier,
    userDirectory,
    pool: reader,
    logger,
    databaseUrl: streamUrl.toString(),
  });
  const handler = createRoutes({
    verifier,
    userDirectory,
    agents: stubAgents(() => ({})),
    pool: reader,
    webOrigin: 'https://app.example',
    sharedFiles,
    computer: options.computer,
  });
  const server: HttpServer = await startHttpServer({
    service: 'platform-api',
    port: 0,
    host: '127.0.0.1',
    logger,
    handler,
    onUpgrade: stream.onUpgrade,
  });
  const harness = {
    base: `http://127.0.0.1:${server.port}`,
    wsUrl: `ws://127.0.0.1:${server.port}/v1/stream`,
    store,
    apiStore: sharedFiles.store,
    faults,
    admin,
    files,
    agents,
    orphans,
    userA,
    userB,
    async close() {
      await stream.close();
      await server.close();
      await Promise.all([admin.end(), files.end(), reader.end(), agents.end()]);
    },
  };
  return settings === undefined
    ? (harness as Harness)
    : { ...harness, settings, object: rootRequester(settings) };
}
