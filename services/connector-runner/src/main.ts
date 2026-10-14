import { pathToFileURL } from 'node:url';
import { Executor } from '@magnet/guard-proto';
import { createLogger, loadConfig, startGrpcServer, startHealthServer } from '@magnet/service-kit';
import { configSchema } from './config.js';
import type { Config } from './config.js';
import { createExecuteHandler } from './executor.js';
import type { ConnectorRegistry } from './executor.js';

const SERVICE_NAME = 'connector-runner';

/** Handle to the running servers. */
export interface Running {
  port: number;
  grpcPort: number;
  close(): Promise<void>;
}

/**
 * Start connector-runner (health + gRPC Executor).
 * @param config - parsed service configuration.
 * @param connectors - connector registry (empty by default).
 * @returns the running server handle.
 */
export async function start(config: Config, connectors?: ConnectorRegistry): Promise<Running> {
  const logger = createLogger(SERVICE_NAME, config.LOG_LEVEL);
  const health = await startHealthServer({ service: SERVICE_NAME, port: config.PORT, logger });
  const execute = createExecuteHandler({
    connectors,
    logger,
    egressProxyUrl: config.EGRESS_PROXY_URL,
  });
  const grpc = await startGrpcServer({
    service: SERVICE_NAME,
    port: config.GRPC_PORT,
    logger,
    routes: (router) => router.service(Executor, { execute }),
  });
  return {
    port: health.port,
    grpcPort: grpc.port,
    close: async () => {
      await Promise.all([health.close(), grpc.close()]);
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
