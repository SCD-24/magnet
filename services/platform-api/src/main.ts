import { readFileSync } from 'node:fs';
import { createPool } from '@magnet/db';
import {
  checkPeerUrls,
  createBearerVerifier,
  createLogger,
  insecureDevAuthEnabled,
  loadConfig,
  runAsMain,
  sendError,
  startHttpServer,
} from '@magnet/service-kit';
import type { HttpServer } from '@magnet/service-kit';
import type pg from 'pg';
import { deploymentBudgetOf } from './agent-budget-default.js';
import type { BudgetLimits } from './agent-budget-default.js';
import { createAgentRoutinesHandler } from './agent-routines.js';
import { restoringUserDirectory } from './admin-restore.js';
import { buildClients } from './clients.js';
import { COMPUTER_STREAM_PATH, createComputerStream } from './computer-stream.js';
import type { ClientDeps } from './clients.js';
import {
  DEFAULT_INTERNAL_PORT,
  REQUIRED_IN_PRODUCTION,
  configSchema,
  serverBuild,
} from './config.js';
import type { Config, ServerBuild } from './config.js';
import { createRoutes } from './routes.js';
import { buildSharedFilesService } from './shared-files-service.js';
import type { SharedFilesSettings } from './shared-files-service.js';
import { createStream } from './stream.js';
import type { Stream } from './stream.js';
import { createUserCache, invalidatingAgentAdmin } from './user-cache.js';
import { startLicensing } from './lease-loop.js';
import { startSecretsResync } from './secrets-resync.js';
import { startUsageReportLoop } from './usage-report-loop.js';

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
  const memory = config.MEMORY_ENGINE_URL;
  if (memory !== undefined && !memory.startsWith('https://')) {
    throw new Error('MEMORY_ENGINE_URL must be https:// (mTLS) when NODE_ENV is production');
  }
  const tools = config.TOOL_REGISTRY_URL;
  if (tools !== undefined && !tools.startsWith('https://')) {
    throw new Error('TOOL_REGISTRY_URL must be https:// (mTLS) when NODE_ENV is production');
  }
}

type FullDeps = ClientDeps & {
  db: string;
  issuer: string;
  audience: string;
  origin: string;
  discoveryUrl?: string;
  sharedFiles?: SharedFilesSettings;
  computerTicketSecret?: string;
  computerVmsAvailable?: boolean;
  nativeDevelopment?: boolean;
  webSearchProvider?: string;
  server?: ServerBuild | undefined;
  deploymentBudget?: BudgetLimits;
  licenseKey?: string;
  licenseServerUrl?: string;
  usageReportUrl?: string;
};
type Logger = ReturnType<typeof createLogger>;

function bearerVerifierOf(deps: FullDeps) {
  return createBearerVerifier({
    issuer: deps.issuer,
    audience: deps.audience,
    ...(deps.discoveryUrl ? { discoveryUrl: deps.discoveryUrl } : {}),
  });
}

/**
 * The registry clients plus an EnsureUser cache; the AgentAdmin client drops a user's entry on
 * the calls that can change their default agent.
 * @param clients - the built clients.
 */
function withUserCache(clients: ReturnType<typeof buildClients>) {
  const userCache = createUserCache();
  const admin = clients.agentAdmin;
  return {
    ...clients,
    userCache,
    agentAdmin: admin === undefined ? undefined : invalidatingAgentAdmin(admin, userCache),
  };
}

/** The settings {@link createRoutes} takes from the full deps as they are. */
const routeSettings = (deps: FullDeps) => ({
  computerTicketSecret: deps.computerTicketSecret,
  computerVmsAvailable: deps.computerVmsAvailable,
  nativeDevelopment: deps.nativeDevelopment,
  webSearchProvider: deps.webSearchProvider,
  server: deps.server,
  deploymentBudget: deps.deploymentBudget,
  licenseKey: deps.licenseKey,
  licenseServerUrl: deps.licenseServerUrl,
});

function buildFull(logger: Logger, deps: FullDeps) {
  const pool = createPool(deps.db);
  const verifier = bearerVerifierOf(deps);
  const built = buildClients(deps);
  // A suspended listed admin re-applies the cap (admin-restore.ts); licensing starts below.
  const restore = (): Promise<void> => licensing.applyCap();
  const clients = { ...built, userDirectory: restoringUserDirectory(built.userDirectory, restore) };
  const sharedFiles =
    deps.sharedFiles && buildSharedFilesService(deps.db, deps.sharedFiles, logger);
  const routed = withUserCache(clients);
  const licensing = licensingOf(pool, deps, logger, routed.userCache);
  const handler = createRoutes({
    ...{ verifier, pool, webOrigin: deps.origin, sharedFiles, ...routeSettings(deps), logger },
    renewLease: licensing.renewLease,
    ...routed,
  });
  const stream = buildStream({ logger, deps, verifier, pool, clients });
  const usageReport = usageReportOf(pool, deps, logger);
  // #45 W8 (migration 0337): writes again the Vault host indexes of the hosts the migration changed.
  const resync = startSecretsResync({ pool, userSecrets: clients.userSecrets, logger });
  const closePools = async (): Promise<void> => {
    await Promise.all([usageReport.stop(), licensing.stop(), resync.stop()]);
    await Promise.all([pool.end(), sharedFiles?.pool.end()]);
  };
  return { closePools, handler, stream, pool };
}

/** The verified-lease cap resolver, registered before any request, and the lease loop. */
function licensingOf(pool: pg.Pool, deps: FullDeps, logger: Logger, cache: { clear(): void }) {
  const { licenseKey, licenseServerUrl } = deps;
  return startLicensing({
    ...{ pool, licenseKey, licenseServerUrl, nodeEnv: process.env.NODE_ENV, logger },
    clearUserCache: () => cache.clear(),
  });
}

/** The daily usage report loop: off unless MAGNET_LICENSE_HEARTBEAT_URL is set in production. */
function usageReportOf(pool: ReturnType<typeof createPool>, deps: FullDeps, logger: Logger) {
  return startUsageReportLoop({
    ...{ pool, url: deps.usageReportUrl, nodeEnv: process.env.NODE_ENV, logger },
    version: deps.server?.version,
    license: { licenseKey: deps.licenseKey, licenseServerUrl: deps.licenseServerUrl },
  });
}

/** The upgrade hub: `/v1/stream` events plus the `/v1/computer/stream` desktop gateway. */
function buildStream(a: {
  logger: Logger;
  deps: FullDeps;
  verifier: ReturnType<typeof createBearerVerifier>;
  pool: ReturnType<typeof createPool>;
  clients: ReturnType<typeof buildClients>;
}): Stream {
  const { logger, verifier, pool, clients } = a;
  const { userDirectory, agents, computer, guard } = clients;
  const events = createStream({ verifier, userDirectory, pool, logger, databaseUrl: a.deps.db });
  const desktop = createComputerStream({
    ...{ verifier, userDirectory, logger, agents, computer, guard },
    ticketSecret: a.deps.computerTicketSecret,
    pool,
    databaseUrl: a.deps.db,
  });
  return routeUpgrades(events, desktop);
}

/**
 * Send each WebSocket upgrade to the hub that owns its path; closing closes both.
 * @param events - the /v1/stream event hub.
 * @param computer - the /v1/computer/stream desktop gateway.
 */
function routeUpgrades(events: Stream, computer: Stream): Stream {
  return {
    onUpgrade(req, socket, head) {
      const path = (req.url ?? '').split('?')[0];
      (path === COMPUTER_STREAM_PATH ? computer : events).onUpgrade(req, socket, head);
    },
    close: async () => {
      await Promise.all([events.close(), computer.close()]);
    },
  };
}

/**
 * Start the internal mTLS listener (agent-worker routine mutations) with the workload
 * certificate as server material; without it the listener is not served.
 */
async function startInternal(
  config: Config,
  logger: Logger,
  a: { deps: FullDeps; pool: ReturnType<typeof createPool> },
): Promise<HttpServer | undefined> {
  const { tls } = a.deps;
  if (tls === undefined) {
    logger.warn(
      { event: 'internal.disabled' },
      'workload TLS not configured; POST /v1/routine-actions disabled',
    );
    return undefined;
  }
  return startHttpServer({
    service: SERVICE_NAME,
    port: config.INTERNAL_PORT ?? DEFAULT_INTERNAL_PORT,
    logger,
    handler: createAgentRoutinesHandler({ pool: a.pool, logger }),
    tls: { cert: readFileSync(tls.cert), key: readFileSync(tls.key), ca: readFileSync(tls.ca) },
  });
}

/** Close the stream, then the given servers in order, then the pools. */
async function closeAll(
  built: { stream: Stream; closePools: () => Promise<void> },
  servers: (HttpServer | undefined)[],
): Promise<void> {
  await built.stream.close();
  for (const s of servers) await s?.close();
  await built.closePools();
}

/**
 * Start the full server and the internal listener; if either fails to listen, everything already
 * started (servers, stream, pools) is closed before rethrowing.
 * @param config - parsed configuration.
 * @param logger - service logger.
 * @param deps - required settings.
 */
export async function startFull(
  config: Config,
  logger: Logger,
  deps: FullDeps,
): Promise<HttpServer> {
  const built = buildFull(logger, deps);
  const { handler, stream, pool } = built;
  const server = await startHttpServer({
    ...{ service: SERVICE_NAME, port: config.PORT, logger, handler },
    onUpgrade: stream.onUpgrade,
  }).catch(async (err: unknown) => {
    await closeAll(built, []);
    throw err;
  });
  const internal = await startInternal(config, logger, { deps, pool }).catch(
    async (err: unknown) => {
      await closeAll(built, [server]);
      throw err;
    },
  );
  return { port: server.port, close: () => closeAll(built, [internal, server]) };
}

/** Shared-folder object store settings, or undefined when it is not configured. */
function sharedFilesSettings(config: Config): SharedFilesSettings | undefined {
  const endpoint = config.SHARED_FILES_S3_ENDPOINT;
  const accessKey = config.SHARED_FILES_S3_ACCESS_KEY;
  const secretKey = config.SHARED_FILES_S3_SECRET_KEY;
  if (!endpoint || !accessKey || !secretKey) return undefined;
  return {
    endpoint,
    accessKey,
    secretKey,
    region: config.SHARED_FILES_S3_REGION,
    bucket: config.SHARED_FILES_S3_BUCKET,
    quotaBytes: config.SHARED_FILES_QUOTA_BYTES,
  };
}

/**
 * Computer Runtime settings and the NATIVE_DEVELOPMENT flag from config. `computerVmsAvailable` is false unless
 * COMPUTER_VMS_AVAILABLE is set, because computer-runtime has no real VM driver yet.
 */
function computerSettings(
  config: Config,
): Pick<
  FullDeps,
  'computerUrl' | 'computerTicketSecret' | 'computerVmsAvailable' | 'nativeDevelopment'
> {
  const { COMPUTER_URL: computerUrl, COMPUTER_TICKET_SECRET: computerTicketSecret } = config;
  return {
    ...(computerUrl ? { computerUrl } : {}),
    ...(computerTicketSecret ? { computerTicketSecret } : {}),
    computerVmsAvailable: config.COMPUTER_VMS_AVAILABLE ?? false,
    nativeDevelopment: config.NATIVE_DEVELOPMENT ?? false,
  };
}

/**
 * Optional client settings (guard, workload TLS, registry mTLS, model gateway) from config, plus
 * the dev-only plaintext registry admin and Computer Runtime fallbacks (on only with
 * MAGNET_INSECURE_DEV_AUTH=1, and never when NODE_ENV is production).
 */
export function optionalDeps(
  config: Config,
): Omit<FullDeps, 'db' | 'issuer' | 'audience' | 'registry' | 'origin'> {
  const { GUARD_URL: url, GUARD_TLS_CERT: cert, GUARD_TLS_KEY: key, GUARD_TLS_CA: ca } = config;
  const tls = cert && key && ca ? { cert, key, ca } : undefined;
  const { REGISTRY_MTLS_URL: registryMtls, MODEL_GATEWAY_URL: modelGatewayUrl } = config;
  const { MEMORY_ENGINE_URL: memoryEngineUrl, TOOL_REGISTRY_URL: toolRegistryUrl } = config;
  const discoveryUrl = config.OIDC_DISCOVERY_URL;
  const sharedFiles = sharedFilesSettings(config);
  return {
    devPlaintextRegistryAdmin: insecureDevAuthEnabled(),
    devPlaintextComputer: insecureDevAuthEnabled(),
    ...(url ? { guardUrl: url } : {}),
    ...(tls ? { tls } : {}),
    ...(registryMtls ? { registryMtls } : {}),
    ...(modelGatewayUrl ? { modelGatewayUrl } : {}),
    ...computerSettings(config),
    ...(config.WEB_SEARCH_PROVIDER ? { webSearchProvider: config.WEB_SEARCH_PROVIDER } : {}),
    ...(memoryEngineUrl ? { memoryEngineUrl } : {}),
    ...(toolRegistryUrl ? { toolRegistryUrl } : {}),
    ...(config.OAUTH_BROKER_URL ? { oauthBrokerUrl: config.OAUTH_BROKER_URL } : {}),
    ...(discoveryUrl ? { discoveryUrl } : {}),
    ...(sharedFiles ? { sharedFiles } : {}),
  };
}

/**
 * Full-mode guard check: the GUARD_TLS_* trio without GUARD_URL is refused, and a missing guard
 * is logged so approvals and rules answer 502 knowingly. Config keeps the base env startable.
 * @param config - parsed service configuration.
 * @param logger - service logger.
 * @throws Error when the GUARD_TLS_* trio is set and GUARD_URL is not.
 */
export function assertGuardWired(config: Config, logger: Logger): void {
  const { GUARD_URL: url, GUARD_TLS_CERT: cert, GUARD_TLS_KEY: key, GUARD_TLS_CA: ca } = config;
  if (url) return;
  if (cert && key && ca) {
    throw new Error(
      'GUARD_URL is unset but GUARD_TLS_* is set: approvals would answer 502 guard_unavailable',
    );
  }
  logger.error({ event: 'guard.disabled' }, 'approvals and rules routes will answer 502');
}

/**
 * Full-mode check of the gRPC peer URL settings: http:// warns, and is refused when NODE_ENV is
 * production.
 * @param config - parsed service configuration.
 * @param logger - service logger.
 * @throws Error naming an http:// setting when NODE_ENV is production.
 */
function checkGrpcPeers(config: Config, logger: Logger): void {
  checkPeerUrls(
    {
      REGISTRY_URL: config.REGISTRY_URL,
      REGISTRY_MTLS_URL: config.REGISTRY_MTLS_URL,
      GUARD_URL: config.GUARD_URL,
      MODEL_GATEWAY_URL: config.MODEL_GATEWAY_URL,
      COMPUTER_URL: config.COMPUTER_URL,
      MEMORY_ENGINE_URL: config.MEMORY_ENGINE_URL,
      TOOL_REGISTRY_URL: config.TOOL_REGISTRY_URL,
      OAUTH_BROKER_URL: config.OAUTH_BROKER_URL,
    },
    logger,
  );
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
      sendError(res, HTTP_NOT_FOUND, 'not_found', 'not found');
    };
    return startHttpServer({ service: SERVICE_NAME, port: config.PORT, logger, handler });
  }
  assertGuardWired(config, logger);
  checkGrpcPeers(config, logger);
  const { MAGNET_LICENSE_KEY: licenseKey, MAGNET_LICENSE_SERVER_URL: licenseServerUrl } = config;
  const usageReportUrl = config.MAGNET_LICENSE_HEARTBEAT_URL;
  const full = {
    ...{ db, issuer, audience, registry, origin, server: serverBuild(config) },
    ...(licenseKey ? { licenseKey } : {}),
    ...(licenseServerUrl ? { licenseServerUrl } : {}),
    ...(usageReportUrl ? { usageReportUrl } : {}),
  };
  const deploymentBudget = deploymentBudgetOf(config);
  return startFull(config, logger, { ...full, deploymentBudget, ...optionalDeps(config) });
}

await runAsMain(import.meta.url, () => start(loadConfig(configSchema)));
