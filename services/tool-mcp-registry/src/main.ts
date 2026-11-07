import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { ToolAdmin, ToolCatalog } from '@magnet/guard-proto';
import pg from 'pg';
import { createLogger, loadConfig, startGrpcServer, startHealthServer } from '@magnet/service-kit';
import { DEFAULT_MCP_REFRESH_INTERVAL_MS, configSchema } from './config.js';
import type { Config } from './config.js';
import { createConnectionsAdmin } from './connections-admin.js';
import { createConnectionsWrite } from './connections-write.js';
import { createListedAdmin } from './listed-admin.js';
import { loadListedConnectors } from './listed-connectors.js';
import type { ListedConnector } from './listed-connectors.js';
import { createMcpAdmin } from './mcp-admin.js';
import { createListMcpServers } from './mcp-list.js';
import { createMcpIntrospector } from './mcp-introspector.js';
import type { McpIntrospector } from './mcp-introspector.js';
import { refreshEdges, startRefreshLoop } from './mcp-refresh-loop.js';
import { createDescribeTools } from './tool-catalog.js';
import { createToolsAdmin } from './tools-admin.js';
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

type Tls = NonNullable<Parameters<typeof startGrpcServer>[0]['tls']>;

function tlsOf(config: StartConfig): Tls | undefined {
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

function registerRoutes(
  router: Parameters<typeof registerToolRisk>[0],
  pool: pg.Pool,
  logger: ReturnType<typeof createLogger>,
  connectors: readonly ListedConnector[],
  introspect: McpIntrospector,
): void {
  registerToolRisk(router, pool, logger);
  router.service(ToolCatalog, { describeTools: createDescribeTools(pool, logger) });
  router.service(ToolAdmin, {
    ...createToolsAdmin(pool, logger),
    ...createMcpAdmin(pool, logger, introspect),
    ...createConnectionsAdmin(pool, logger),
    ...createConnectionsWrite(pool, logger),
    ...createListedAdmin(pool, logger, connectors),
    listMcpServers: createListMcpServers(pool),
  });
}

/** Load the listed connectors; a refused data file is logged and left out. */
async function loadConnectors(
  config: StartConfig,
  logger: ReturnType<typeof createLogger>,
): Promise<ListedConnector[]> {
  const { connectors, rejected } = await loadListedConnectors(config.LISTED_CONNECTORS_DIR);
  for (const r of rejected)
    logger.warn({ file: r.file, reason: r.reason }, 'listed connector refused');
  logger.info({ count: connectors.length }, 'listed connectors loaded');
  return connectors;
}

/** Stop the listeners in order, then end the pool. */
async function closeAll(listeners: { close(): Promise<void> }[], pool: pg.Pool): Promise<void> {
  for (const l of listeners) await l.close();
  await pool.end();
}

function startLoop(
  config: StartConfig,
  pool: pg.Pool,
  introspect: McpIntrospector,
  logger: ReturnType<typeof createLogger>,
  connectors: readonly ListedConnector[],
) {
  return startRefreshLoop({
    intervalMs: config.MCP_REFRESH_INTERVAL_MS ?? DEFAULT_MCP_REFRESH_INTERVAL_MS,
    ...refreshEdges(pool, introspect, connectors, logger),
    logger,
  });
}

async function startRpc(
  config: StartConfig,
  grpcPort: number,
  logger: ReturnType<typeof createLogger>,
  health: Awaited<ReturnType<typeof startHealthServer>>,
  pool: pg.Pool,
  connectors: readonly ListedConnector[],
): Promise<Running> {
  const tls = tlsOf(config);
  const introspect = createMcpIntrospector(config.GUARD_URL, tls);
  const grpc = await startGrpcServer({
    service: SERVICE_NAME,
    port: grpcPort,
    logger,
    routes: (router) => registerRoutes(router, pool, logger, connectors, introspect),
    ...(tls === undefined ? {} : { tls }),
  }).catch(cleanupThenThrow(health, pool));
  const refreshLoop = startLoop(config, pool, introspect, logger, connectors);
  return {
    port: health.port,
    grpcPort: grpc.port,
    close: () => closeAll([refreshLoop, grpc, health], pool),
  };
}

/**
 * Start tool-mcp-registry. The gRPC ToolRisk and ToolAdmin services run only when
 * DATABASE_URL and GRPC_PORT are configured.
 * @param config - parsed service configuration.
 * @returns the running service handle.
 * @throws Error when DATABASE_URL is unset and NODE_ENV is production.
 */
export async function start(config: StartConfig): Promise<Running> {
  if (config.DATABASE_URL === undefined && process.env.NODE_ENV === 'production') {
    throw new Error('DATABASE_URL is required when NODE_ENV is production');
  }
  const logger = createLogger(SERVICE_NAME, config.LOG_LEVEL);
  const health = await startHealthServer({ service: SERVICE_NAME, port: config.PORT, logger });
  if (config.DATABASE_URL === undefined || config.GRPC_PORT === undefined) return health;
  const pool = new pg.Pool({ connectionString: config.DATABASE_URL });
  const connectors = await loadConnectors(config, logger).catch(cleanupThenThrow(health, pool));
  return startRpc(config, config.GRPC_PORT, logger, health, pool, connectors);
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
