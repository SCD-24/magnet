import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import type { ConnectRouter } from '@connectrpc/connect';
import { createPool } from '@magnet/db';
import { BrainLookup } from '@magnet/guard-proto';
import { createLogger, loadConfig, startGrpcServer, startHealthServer } from '@magnet/service-kit';
import type { HealthServer, Logger } from '@magnet/service-kit';
import type pg from 'pg';
import { registerAdmin } from './admin.js';
import { registerBrainAdmin } from './brain-admin.js';
import { createBeforeCallHandlers } from './brain-before-call.js';
import { createBrainLookupHandlers } from './brain-lookup.js';
import { runBrainJob } from './brain/job.js';
import { startBrainLoop } from './brain/loop.js';
import type { BrainLoop } from './brain/loop.js';
import { configSchema } from './config.js';
import type { Config } from './config.js';
import { registerContext } from './context.js';

const SERVICE_NAME = 'memory-engine';

/** Handle to the running servers. */
export interface Running {
  /** HTTP health port. */
  port: number;
  /** gRPC port, when DATABASE_URL is configured. */
  grpcPort?: number;
  close(): Promise<void>;
}

type Tls = NonNullable<Parameters<typeof startGrpcServer>[0]['tls']>;

function tlsOf(config: Config): Tls | undefined {
  const { GRPC_TLS_CERT: cert, GRPC_TLS_KEY: key, GRPC_TLS_CA: ca } = config;
  if (cert === undefined || key === undefined || ca === undefined) return undefined;
  return { cert: readFileSync(cert), key: readFileSync(key), ca: readFileSync(ca) };
}

function cleanupThenThrow(health: HealthServer, pool: pg.Pool): (err: unknown) => Promise<never> {
  return async (err) => {
    await health.close();
    await pool.end();
    throw err;
  };
}

function registerRoutes(pool: pg.Pool, logger: Logger): (router: ConnectRouter) => void {
  return (router) => {
    registerContext(router, pool);
    registerAdmin(router, pool);
    registerBrainAdmin(router, pool, logger);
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

async function startRpc(
  config: Config,
  logger: ReturnType<typeof createLogger>,
  health: HealthServer,
  pool: pg.Pool,
): Promise<Running> {
  const tls = tlsOf(config);
  const grpc = await startGrpcServer({
    service: SERVICE_NAME,
    port: config.GRPC_PORT,
    logger,
    routes: registerRoutes(pool, logger),
    ...(tls === undefined ? {} : { tls }),
  }).catch(cleanupThenThrow(health, pool));
  const brain = startBrain(config, logger, pool);
  // The loop stops first so no run is left holding a pool client when the pool ends.
  const close = inOrder([
    () => brain.stop(),
    () => grpc.close(),
    () => health.close(),
    () => pool.end(),
  ]);
  return { port: health.port, grpcPort: grpc.port, close };
}

/**
 * Start memory-engine: health server, plus gRPC MemoryContext and the brain job loop (after the
 * RPC server is up; BRAIN_JOB_INTERVAL_MS=0 disables it) when DATABASE_URL is set.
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

const entry = process.argv[1];
if (entry !== undefined && import.meta.url === pathToFileURL(entry).href) {
  const server = await start(loadConfig(configSchema));
  const shutdown = (): void => {
    void server.close().then(() => process.exit(0));
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
}
