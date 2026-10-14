import { pathToFileURL } from 'node:url';
import pg from 'pg';
import { createLogger, loadConfig, startGrpcServer, startHealthServer } from '@magnet/service-kit';
import { configSchema } from './config.js';
import type { Config } from './config.js';
import { registerPrincipals } from './principals.js';

const SERVICE_NAME = 'agent-registry';

/** Handle to the running servers. */
export interface Running {
  /** HTTP health port. */
  port: number;
  /** gRPC port, when DATABASE_URL is configured. */
  grpcPort?: number;
  close(): Promise<void>;
}

/**
 * Start agent-registry: health server, plus gRPC Principals when DATABASE_URL is set.
 * @param config - parsed service configuration.
 * @returns the running servers handle.
 */
export async function start(config: Config): Promise<Running> {
  const logger = createLogger(SERVICE_NAME, config.LOG_LEVEL);
  const health = await startHealthServer({ service: SERVICE_NAME, port: config.PORT, logger });
  if (config.DATABASE_URL === undefined) {
    logger.warn('DATABASE_URL not set; gRPC Principals server disabled');
    return health;
  }
  const pool = new pg.Pool({ connectionString: config.DATABASE_URL });
  const grpc = await startGrpcServer({
    service: SERVICE_NAME,
    port: config.GRPC_PORT,
    logger,
    routes: (router) => registerPrincipals(router, pool),
  });
  return {
    port: health.port,
    grpcPort: grpc.port,
    close: async () => {
      await grpc.close();
      await health.close();
      await pool.end();
    },
  };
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
