import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import pg from 'pg';
import { RESERVED_HANDLES } from '@magnet/api-contract';
import type { ConnectRouter } from '@connectrpc/connect';
import { createLogger, loadConfig, startGrpcServer, startHealthServer } from '@magnet/service-kit';
import { configSchema } from './config.js';
import type { Config } from './config.js';
import { registerAdmin } from './admin.js';
import { registerAgents } from './agents.js';
import { registerChannelLinks } from './channel-links.js';
import { registerPrincipals } from './principals.js';
import { registerUsers } from './users.js';

const SERVICE_NAME = 'agent-registry';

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

function cleanupThenThrow(
  health: { close(): Promise<void> },
  pool: pg.Pool,
): (err: unknown) => Promise<never> {
  return async (err) => {
    await health.close();
    await pool.end();
    throw err;
  };
}

/** Mount every agent-registry gRPC service (Principals, UserDirectory, Agents, AgentAdmin). */
function registryRoutes(pool: pg.Pool): (router: ConnectRouter) => void {
  return (router) => {
    registerPrincipals(router, pool);
    registerUsers(router, pool);
    registerAgents(router, pool);
    registerAdmin(router, pool);
    registerChannelLinks(router, pool);
  };
}

/**
 * One-time startup check: log a warning per active agent whose handle is reserved (legacy rows
 * kept as-is). Never throws, so it cannot block startup.
 * @param pool - pg pool.
 * @param logger - service logger.
 */
export async function warnReservedHandles(
  pool: Pick<pg.Pool, 'query'>,
  logger: ReturnType<typeof createLogger>,
): Promise<void> {
  try {
    const res = await pool.query<{ agent_id: string; handle: string }>(
      "SELECT agent_id, handle FROM registry.handle WHERE handle = ANY($1) AND state = 'active'",
      [[...RESERVED_HANDLES]],
    );
    for (const { agent_id: agentId, handle } of res.rows) {
      logger.warn(
        { agentId, handle },
        'agent has a reserved handle; kept, but it cannot be re-used',
      );
    }
  } catch (err) {
    logger.error({ err }, 'reserved-handle startup check failed');
  }
}

async function startRpc(
  config: Config,
  logger: ReturnType<typeof createLogger>,
  health: Awaited<ReturnType<typeof startHealthServer>>,
  pool: pg.Pool,
): Promise<Running> {
  const tls = tlsOf(config);
  const grpc = await startGrpcServer({
    service: SERVICE_NAME,
    port: config.GRPC_PORT,
    logger,
    routes: registryRoutes(pool),
    ...(tls === undefined ? {} : { tls }),
  }).catch(cleanupThenThrow(health, pool));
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

/**
 * Start agent-registry: health server, plus gRPC Principals when DATABASE_URL is set.
 * @param config - parsed service configuration.
 * @returns the running servers handle.
 * @throws Error when DATABASE_URL is unset and NODE_ENV is production.
 */
export async function start(config: Config): Promise<Running> {
  if (config.DATABASE_URL === undefined && process.env.NODE_ENV === 'production') {
    throw new Error('DATABASE_URL is required when NODE_ENV is production');
  }
  const logger = createLogger(SERVICE_NAME, config.LOG_LEVEL);
  const health = await startHealthServer({ service: SERVICE_NAME, port: config.PORT, logger });
  if (config.DATABASE_URL === undefined) {
    logger.warn('DATABASE_URL not set; gRPC Principals server disabled');
    return health;
  }
  const pool = new pg.Pool({ connectionString: config.DATABASE_URL });
  void warnReservedHandles(pool, logger);
  return startRpc(config, logger, health, pool);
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
