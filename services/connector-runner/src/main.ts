import { Executor } from '@magnet/guard-proto';
import type { ExecuteRequest, ExecuteResponse } from '@magnet/guard-proto';
import {
  createLogger,
  loadConfig,
  readGrpcTls,
  requireCaller,
  runAsMain,
  startGrpcServer,
  startHealthServer,
} from '@magnet/service-kit';
import type { HandlerContext } from '@connectrpc/connect';
import { EXECUTOR_CALLERS } from './callers.js';
import { configSchema } from './config.js';
import type { Config } from './config.js';
import { createExecuteHandler } from './executor.js';
import type { ConnectorRegistry } from './executor.js';
import { defaultRegistry } from './registry.js';

const SERVICE_NAME = 'connector-runner';

/** Handle to the running servers. */
export interface Running {
  port: number;
  grpcPort: number;
  close(): Promise<void>;
}

/** Restrict Execute to {@link EXECUTOR_CALLERS} (no-op under the insecure dev flag). */
function callerGuarded(
  execute: (req: ExecuteRequest) => Promise<ExecuteResponse>,
): (req: ExecuteRequest, ctx: HandlerContext) => Promise<ExecuteResponse> {
  return (req, ctx) => {
    requireCaller(ctx, EXECUTOR_CALLERS);
    return execute(req);
  };
}

/**
 * Start connector-runner (health + gRPC Executor).
 * @param config - parsed service configuration.
 * @param connectors - connector registry (defaults per {@link defaultRegistry}).
 * @returns the running server handle.
 */
export async function start(config: Config, connectors?: ConnectorRegistry): Promise<Running> {
  const logger = createLogger(SERVICE_NAME, config.LOG_LEVEL);
  const health = await startHealthServer({ service: SERVICE_NAME, port: config.PORT, logger });
  const egressProxyUrl = config.EGRESS_PROXY_URL;
  const execute = createExecuteHandler({
    connectors: connectors ?? defaultRegistry(config),
    logger,
    egressProxyUrl,
  });
  const tls = readGrpcTls(config);
  const grpc = await startGrpcServer({
    service: SERVICE_NAME,
    port: config.GRPC_PORT,
    logger,
    routes: (router) => router.service(Executor, { execute: callerGuarded(execute) }),
    ...(tls === undefined ? {} : { tls }),
  }).catch((err: unknown) => health.close().then(() => Promise.reject(err)));
  return {
    port: health.port,
    grpcPort: grpc.port,
    close: async () => {
      await Promise.all([health.close(), grpc.close()]);
    },
  };
}

await runAsMain(import.meta.url, () => start(loadConfig(configSchema)));
