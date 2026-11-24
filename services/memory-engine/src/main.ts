import type { ConnectRouter } from '@connectrpc/connect';
import { createPool, createS3Store } from '@magnet/db';
import { BrainLookup, KnowledgeAdmin } from '@magnet/guard-proto';
import {
  cleanupThenThrow,
  createLogger,
  loadConfig,
  readGrpcTls,
  runAsMain,
  startGrpcServer,
  startHealthServer,
} from '@magnet/service-kit';
import type { HealthServer, Logger } from '@magnet/service-kit';
import type pg from 'pg';
import { registerAdmin } from './admin.js';
import { registerBrainAdmin } from './brain-admin.js';
import { createBeforeCallHandlers } from './brain-before-call.js';
import { createBrainLookupHandlers } from './brain-lookup.js';
import { runBrainJob } from './brain/job.js';
import { startBrainLoop } from './brain/loop.js';
import type { BrainLoop } from './brain/loop.js';
import { configSchema, filesSettings, retrievalSettings } from './config.js';
import type { Config } from './config.js';
import { registerContext } from './context.js';
import { createEmbedder } from './retrieval/embed-client.js';
import { embedPending } from './retrieval/embed-pass.js';
import { runIndexer } from './retrieval/index-run.js';
import { pinsHandlers } from './retrieval/pins-service.js';
import type { IndexRunResult } from './retrieval/index-run.js';
import { startIndexLoop } from './retrieval/loop.js';
import { registerRetrieval } from './retrieval/service.js';
import type { RetrievalDeps } from './retrieval/service.js';
import { settingsHandlers } from './retrieval/settings.js';

const SERVICE_NAME = 'memory-engine';

/** Handle to the running servers. */
export interface Running {
  /** HTTP health port. */
  port: number;
  /** gRPC port, when DATABASE_URL is configured. */
  grpcPort?: number;
  close(): Promise<void>;
}

/**
 * Register KnowledgeAdmin (pins and the embedding setting; platform-api only). Without the store,
 * a pin from a path answers pin_unreadable; a typed-in pin still works.
 */
function registerKnowledgeAdmin(router: ConnectRouter, pool: pg.Pool, deps: RetrievalDeps): void {
  router.service(KnowledgeAdmin, {
    ...pinsHandlers(pool, deps.retrieval, { store: deps.store }),
    ...settingsHandlers(pool, deps.retrieval),
  });
}

/**
 * The gRPC routes of memory-engine: MemoryContext, Retrieval, KnowledgeAdmin, MemoryAdmin,
 * BrainAdmin and BrainLookup.
 * @param pool - pg pool of the service.
 * @param logger - service logger.
 * @param deps - the retrieval settings, the embedding client and the shared-files store.
 * @param brainJobIntervalMs - the brain job interval Stats reports; unset leaves it out.
 * @returns the routes callback of the gRPC server.
 */
export function registerRoutes(
  pool: pg.Pool,
  logger: Logger,
  deps: RetrievalDeps,
  brainJobIntervalMs?: number,
): (router: ConnectRouter) => void {
  return (router) => {
    registerContext(router, pool, { ...deps, logger });
    registerRetrieval(router, pool, deps);
    registerKnowledgeAdmin(router, pool, deps);
    registerAdmin(router, pool);
    registerBrainAdmin(router, pool, logger, {
      ...(brainJobIntervalMs === undefined ? {} : { jobIntervalMs: brainJobIntervalMs }),
    });
    router.service(BrainLookup, {
      ...createBrainLookupHandlers(pool),
      ...createBeforeCallHandlers(pool),
    });
  };
}

function inOrder(steps: readonly (() => Promise<unknown>)[]): () => Promise<void> {
  return async () => {
    for (const step of steps) await step();
  };
}

function startBrain(config: Config, logger: Logger, pool: pg.Pool): BrainLoop {
  const run = (): Promise<unknown> => runBrainJob(pool, { logger });
  return startBrainLoop({ intervalMs: config.BRAIN_JOB_INTERVAL_MS, logger, run });
}

/**
 * One indexer run: the indexer, with the embed pass of each user through its afterUser hook.
 * @param pool - pg pool of the service.
 * @param logger - service logger.
 * @param deps - the retrieval settings, the embedding client and the shared-files store.
 * @returns the run the index loop calls.
 */
export function indexRun(
  pool: pg.Pool,
  logger: Logger,
  deps: RetrievalDeps,
): () => Promise<IndexRunResult> {
  const pass = { retrieval: deps.retrieval, embedder: deps.embedder, logger };
  const afterUser = async (userId: string): Promise<void> => {
    await embedPending(pool, userId, pass);
  };
  return () => runIndexer(pool, { logger, afterUser, store: deps.store });
}

/**
 * The retrieval deps, built once: the config view, the embedder (none without a gateway) and the
 * shared-files store (none without its settings).
 */
function retrievalDeps(config: Config): RetrievalDeps {
  const files = filesSettings(config);
  const store = files === undefined ? undefined : createS3Store(files);
  return { retrieval: retrievalSettings(config), embedder: createEmbedder(config), store };
}

/** Starts the index and brain loops; returns their stops, the index loop's first. */
function startLoops(
  config: Config,
  logger: Logger,
  pool: pg.Pool,
  deps: RetrievalDeps,
): (() => Promise<void>)[] {
  const index = startIndexLoop(deps.retrieval, logger, indexRun(pool, logger, deps));
  const brain = startBrain(config, logger, pool);
  return [() => index.stop(), () => brain.stop()];
}

async function startRpc(
  config: Config,
  logger: ReturnType<typeof createLogger>,
  health: HealthServer,
  pool: pg.Pool,
): Promise<Running> {
  const tls = readGrpcTls(config);
  const deps = retrievalDeps(config);
  const grpc = await startGrpcServer({
    service: SERVICE_NAME,
    port: config.GRPC_PORT,
    logger,
    routes: registerRoutes(pool, logger, deps, config.BRAIN_JOB_INTERVAL_MS),
    ...(tls === undefined ? {} : { tls }),
  }).catch(cleanupThenThrow(health, pool));
  const loops = startLoops(config, logger, pool, deps);
  // The loops stop first so no run is left holding a pool client when the pool ends.
  const close = inOrder([...loops, () => grpc.close(), () => health.close(), () => pool.end()]);
  return { port: health.port, grpcPort: grpc.port, close };
}

/**
 * Start memory-engine: health server, plus gRPC MemoryContext and Retrieval, the index loop
 * (NATIVE_DEVELOPMENT off or RETRIEVAL_INDEX_INTERVAL_MS=0 disables it) and the brain job loop
 * (BRAIN_JOB_INTERVAL_MS=0 disables it), both after the RPC server is up, when DATABASE_URL is set.
 * @param config - parsed service configuration.
 * @returns the running servers handle.
 */
export async function start(config: Config): Promise<Running> {
  const logger = createLogger(SERVICE_NAME, config.LOG_LEVEL);
  const health = await startHealthServer({ service: SERVICE_NAME, port: config.PORT, logger });
  if (config.DATABASE_URL === undefined) {
    logger.warn('DATABASE_URL not set; gRPC MemoryContext server disabled');
    return health;
  }
  return startRpc(config, logger, health, createPool(config.DATABASE_URL));
}

await runAsMain(import.meta.url, () => start(loadConfig(configSchema)));
