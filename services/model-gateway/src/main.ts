import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import Anthropic from '@anthropic-ai/sdk';
import { createLogger, loadConfig, startGrpcServer, startHealthServer } from '@magnet/service-kit';
import type { HealthServer } from '@magnet/service-kit';
import { configSchema } from './config.js';
import type { Config } from './config.js';
import { registerModelGateway } from './generate.js';
import type { GenerateDeps, MessagesClient } from './generate.js';
import { createVault } from './vault.js';

const SERVICE_NAME = 'model-gateway';

/** Handle to the running servers. */
export interface Running extends HealthServer {
  /** gRPC port, when VAULT_ADDR and VAULT_TOKEN are configured. */
  grpcPort?: number;
}

type Tls = NonNullable<Parameters<typeof startGrpcServer>[0]['tls']>;
type Logger = ReturnType<typeof createLogger>;

function tlsOf(config: Config): Tls | undefined {
  const { GRPC_TLS_CERT: cert, GRPC_TLS_KEY: key, GRPC_TLS_CA: ca } = config;
  if (cert === undefined || key === undefined || ca === undefined) return undefined;
  return { cert: readFileSync(cert), key: readFileSync(key), ca: readFileSync(ca) };
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

function buildDeps(
  config: Config,
  logger: Logger,
  vaultAddr: string,
  vaultToken: string,
): GenerateDeps {
  const vault = createVault({
    addr: vaultAddr,
    token: vaultToken,
    secretPath: config.ANTHROPIC_SECRET_PATH,
  });
  return {
    vault,
    models: { frontier: config.ANTHROPIC_MODEL_FRONTIER, cheap: config.ANTHROPIC_MODEL_CHEAP },
    createClient: (apiKey: string) =>
      new Anthropic({ apiKey, maxRetries: 0 }) as unknown as MessagesClient,
    sleep,
    logger,
  };
}

function closeThenThrow(health: HealthServer): (err: unknown) => Promise<never> {
  return async (err) => {
    await health.close();
    throw err;
  };
}

async function startRpc(
  config: Config,
  logger: Logger,
  health: HealthServer,
  vaultAddr: string,
  vaultToken: string,
): Promise<Running> {
  const deps = buildDeps(config, logger, vaultAddr, vaultToken);
  const tls = tlsOf(config);
  const grpc = await startGrpcServer({
    service: SERVICE_NAME,
    port: config.GRPC_PORT,
    logger,
    routes: (router) => registerModelGateway(router, deps),
    ...(tls === undefined ? {} : { tls }),
  }).catch(closeThenThrow(health));
  return {
    port: health.port,
    grpcPort: grpc.port,
    close: async () => {
      await grpc.close();
      await health.close();
    },
  };
}

/**
 * Start model-gateway: health server, plus gRPC ModelGateway when Vault is configured.
 * @param config - parsed service configuration.
 * @returns the running servers handle.
 */
export async function start(config: Config): Promise<Running> {
  const logger = createLogger(SERVICE_NAME, config.LOG_LEVEL);
  const health = await startHealthServer({ service: SERVICE_NAME, port: config.PORT, logger });
  const { VAULT_ADDR: addr, VAULT_TOKEN: token } = config;
  if (addr === undefined || token === undefined) {
    logger.warn('VAULT_ADDR/VAULT_TOKEN not set; gRPC ModelGateway server disabled');
    return health;
  }
  return startRpc(config, logger, health, addr, token);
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
