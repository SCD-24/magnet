import { pathToFileURL } from 'node:url';
import pg from 'pg';
import { createLogger, loadConfig, startGrpcServer, startHealthServer } from '@magnet/service-kit';
import { configSchema } from './config.js';
import type { Config } from './config.js';
import { registerToolRisk } from './tool-risk.js';

const SERVICE_NAME = 'tool-mcp-registry';

/** Running service handle: health port plus a close that stops every listener. */
export interface Running {
  port: number;
  grpcPort?: number;
  close(): Promise<void>;
}

/** Config accepted by start: only PORT and LOG_LEVEL are required. */
export type StartConfig = Pick<Config, 'PORT' | 'LOG_LEVEL'> & Partial<Config>;

/**
 * Start tool-mcp-registry. The gRPC ToolRisk server runs only when
 * DATABASE_URL and GRPC_PORT are configured.
 * @param config - parsed service configuration.
 * @returns the running service handle.
 */
export async function start(config: StartConfig): Promise<Running> {
  const logger = createLogger(SERVICE_NAME, config.LOG_LEVEL);
  const health = await startHealthServer({ service: SERVICE_NAME, port: config.PORT, logger });
  if (config.DATABASE_URL === undefined || config.GRPC_PORT === undefined) return health;
  const pool = new pg.Pool({ connectionString: config.DATABASE_URL });
  const grpc = await startGrpcServer({
    service: SERVICE_NAME,
    port: config.GRPC_PORT,
    logger,
    routes: (router) => registerToolRisk(router, pool, logger),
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
