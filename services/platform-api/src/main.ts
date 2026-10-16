import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { createPool } from '@magnet/db';
import {
  AgentAdmin,
  Agents,
  ChannelLinks,
  ModelGateway,
  PolicyGuard,
  UserDirectory,
} from '@magnet/guard-proto';
import {
  createBearerVerifier,
  createGrpcClient,
  createLogger,
  loadConfig,
  startHttpServer,
} from '@magnet/service-kit';
import type { HttpServer } from '@magnet/service-kit';
import { REQUIRED_IN_PRODUCTION, configSchema } from './config.js';
import type { Config } from './config.js';
import { createRoutes } from './routes.js';
import { createStream } from './stream.js';

const SERVICE_NAME = 'platform-api';
const HTTP_NOT_FOUND = 404;

function assertProduction(config: Config): void {
  if (process.env.NODE_ENV !== 'production') return;
  for (const key of REQUIRED_IN_PRODUCTION) {
    if (!config[key]?.trim()) throw new Error(`${key} is required when NODE_ENV is production`);
  }
  const gw = config.MODEL_GATEWAY_URL;
  if (gw !== undefined && !gw.startsWith('https://')) {
    throw new Error('MODEL_GATEWAY_URL must be https:// (mTLS) when NODE_ENV is production');
  }
}

type TlsFiles = { cert: string; key: string; ca: string };
type FullDeps = {
  db: string;
  issuer: string;
  audience: string;
  registry: string;
  origin: string;
  guardUrl?: string;
  /** Workload mTLS material shared by the guard and registry mTLS clients. */
  tls?: TlsFiles;
  /** Registry mTLS URL; reuses the guard workload certificate. */
  registryMtls?: string;
  /** ModelGateway gRPC URL; mTLS is used only for an https:// URL. */
  modelGatewayUrl?: string;
};
type Logger = ReturnType<typeof createLogger>;

function readTls(files: TlsFiles): { cert: Buffer; key: Buffer; ca: Buffer } {
  return {
    cert: readFileSync(files.cert),
    key: readFileSync(files.key),
    ca: readFileSync(files.ca),
  };
}

function buildClients(deps: FullDeps) {
  const { tls } = deps;
  const userDirectory = createGrpcClient(UserDirectory, { baseUrl: deps.registry });
  const agents = createGrpcClient(Agents, { baseUrl: deps.registry });
  const guard =
    deps.guardUrl && tls
      ? createGrpcClient(PolicyGuard, { baseUrl: deps.guardUrl, tls: readTls(tls) })
      : undefined;
  const channels =
    deps.registryMtls && tls
      ? createGrpcClient(ChannelLinks, { baseUrl: deps.registryMtls, tls: readTls(tls) })
      : undefined;
  const agentAdmin =
    deps.registryMtls && tls
      ? createGrpcClient(AgentAdmin, { baseUrl: deps.registryMtls, tls: readTls(tls) })
      : undefined;
  const gw = deps.modelGatewayUrl;
  const models = gw
    ? createGrpcClient(ModelGateway, {
        baseUrl: gw,
        ...(tls && gw.startsWith('https://') ? { tls: readTls(tls) } : {}),
      })
    : undefined;
  return { userDirectory, agents, guard, channels, agentAdmin, models };
}

function buildFull(logger: Logger, deps: FullDeps) {
  const pool = createPool(deps.db);
  const verifier = createBearerVerifier({ issuer: deps.issuer, audience: deps.audience });
  const clients = buildClients(deps);
  const { userDirectory } = clients;
  const handler = createRoutes({ verifier, pool, webOrigin: deps.origin, ...clients });
  const stream = createStream({ verifier, userDirectory, pool, logger, databaseUrl: deps.db });
  return { pool, handler, stream };
}

/**
 * Start the full server; if listening fails, the stream and pool are closed before rethrowing.
 * @param config - parsed configuration.
 * @param logger - service logger.
 * @param deps - required settings.
 */
export async function startFull(
  config: Config,
  logger: Logger,
  deps: FullDeps,
): Promise<HttpServer> {
  const { pool, handler, stream } = buildFull(logger, deps);
  const server = await startHttpServer({
    service: SERVICE_NAME,
    port: config.PORT,
    logger,
    handler,
    onUpgrade: stream.onUpgrade,
  }).catch(async (err: unknown) => {
    await stream.close();
    await pool.end();
    throw err;
  });
  const close = async (): Promise<void> => {
    await stream.close();
    await server.close();
    await pool.end();
  };
  return { port: server.port, close };
}

/** Optional client settings (guard, workload TLS, registry mTLS, model gateway) from config. */
function optionalDeps(
  config: Config,
): Omit<FullDeps, 'db' | 'issuer' | 'audience' | 'registry' | 'origin'> {
  const { GUARD_URL: url, GUARD_TLS_CERT: cert, GUARD_TLS_KEY: key, GUARD_TLS_CA: ca } = config;
  const tls = cert && key && ca ? { cert, key, ca } : undefined;
  const { REGISTRY_MTLS_URL: registryMtls, MODEL_GATEWAY_URL: modelGatewayUrl } = config;
  return {
    ...(url ? { guardUrl: url } : {}),
    ...(tls ? { tls } : {}),
    ...(registryMtls ? { registryMtls } : {}),
    ...(modelGatewayUrl ? { modelGatewayUrl } : {}),
  };
}

/**
 * Start platform-api. Without full configuration only /healthz is served.
 * @param config - parsed service configuration.
 * @returns the running HTTP server handle.
 * @throws Error when a required setting is unset and NODE_ENV is production.
 */
export function start(config: Config): Promise<HttpServer> {
  assertProduction(config);
  const logger = createLogger(SERVICE_NAME, config.LOG_LEVEL);
  const { DATABASE_URL: db, OIDC_ISSUER: issuer, OIDC_AUDIENCE: audience } = config;
  const { REGISTRY_URL: registry, WEB_ORIGIN: origin } = config;
  if (!db || !issuer || !audience || !registry || !origin) {
    logger.warn('platform-api configuration incomplete; serving /healthz only');
    const handler: Parameters<typeof startHttpServer>[0]['handler'] = (_req, res) => {
      res.writeHead(HTTP_NOT_FOUND, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'not_found' }));
    };
    return startHttpServer({ service: SERVICE_NAME, port: config.PORT, logger, handler });
  }
  const full = { db, issuer, audience, registry, origin };
  return startFull(config, logger, { ...full, ...optionalDeps(config) });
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
