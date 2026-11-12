import { readFileSync } from 'node:fs';
import type { RequestListener } from 'node:http';
import type { HttpServer, Logger } from '@magnet/service-kit';
import { createPool } from '@magnet/db';
import { UserDirectory } from '@magnet/guard-proto';
import {
  checkPeerUrls,
  createBearerVerifier,
  createGrpcClient,
  createLogger,
  loadConfig,
  runAsMain,
  sendError,
  startHttpServer,
} from '@magnet/service-kit';
import { configSchema } from './config.js';
import type { Config } from './config.js';
import { createChannelMessagesHandler } from './channel-messages.js';
import { createMessagesHandler } from './messages.js';

const SERVICE_NAME = 'event-ingestion';
const HTTP_NOT_FOUND = 404;

/** Handle to the running server. */
export interface Running {
  port: number;
  close(): Promise<void>;
}

const notFound: RequestListener = (_req, res) => {
  sendError(res, HTTP_NOT_FOUND, 'not_found', 'not found');
};

type RequiredKeys =
  'DATABASE_URL' | 'OIDC_ISSUER' | 'OIDC_AUDIENCE' | 'REGISTRY_URL' | 'WEB_ORIGIN';
type FullConfig = Config & Required<Pick<Config, RequiredKeys>>;

function isFull(config: Config): config is FullConfig {
  return [
    config.DATABASE_URL,
    config.OIDC_ISSUER,
    config.OIDC_AUDIENCE,
    config.REGISTRY_URL,
    config.WEB_ORIGIN,
  ].every((v) => v !== undefined);
}

/**
 * Build the agent-registry UserDirectory client: mTLS with the channel workload certificate when
 * the URL is https://; plaintext for http://.
 * @param registryUrl - agent-registry URL (REGISTRY_URL).
 * @param tls - channel workload certificate paths (CHANNEL_TLS_*).
 */
export function userDirectoryClient(
  registryUrl: string,
  tls: Pick<Config, 'CHANNEL_TLS_CERT' | 'CHANNEL_TLS_KEY' | 'CHANNEL_TLS_CA'>,
) {
  const { CHANNEL_TLS_CERT: cert, CHANNEL_TLS_KEY: key, CHANNEL_TLS_CA: ca } = tls;
  const hasTls = cert !== undefined && key !== undefined && ca !== undefined;
  if (!registryUrl.startsWith('https://') || !hasTls) {
    return createGrpcClient(UserDirectory, { baseUrl: registryUrl });
  }
  return createGrpcClient(UserDirectory, {
    baseUrl: registryUrl,
    tls: { cert: readFileSync(cert), key: readFileSync(key), ca: readFileSync(ca) },
  });
}

function buildHandler(config: FullConfig, logger: Logger, pool: ReturnType<typeof createPool>) {
  return createMessagesHandler({
    verifier: createBearerVerifier({
      issuer: config.OIDC_ISSUER,
      audience: config.OIDC_AUDIENCE,
      ...(config.OIDC_DISCOVERY_URL ? { discoveryUrl: config.OIDC_DISCOVERY_URL } : {}),
    }),
    users: userDirectoryClient(config.REGISTRY_URL, config),
    pool,
    webOrigin: config.WEB_ORIGIN,
    logger,
  });
}

function channelPrereqs(config: Config, logger: Logger) {
  const { CHANNEL_TLS_CERT: cert, CHANNEL_TLS_KEY: key, CHANNEL_TLS_CA: ca } = config;
  if (cert === undefined || key === undefined || ca === undefined) {
    logger.warn('channel TLS not configured; POST /v1/channel-messages disabled');
    return undefined;
  }
  const registryUrl = config.REGISTRY_URL;
  if (registryUrl === undefined) {
    logger.warn('REGISTRY_URL not configured; POST /v1/channel-messages disabled');
    return undefined;
  }
  return { cert, key, ca, registryUrl };
}

async function startChannel(
  config: Config,
  logger: Logger,
  pool: ReturnType<typeof createPool>,
): Promise<HttpServer | undefined> {
  const prereqs = channelPrereqs(config, logger);
  if (prereqs === undefined) return undefined;
  const { cert, key, ca, registryUrl } = prereqs;
  return startHttpServer({
    service: SERVICE_NAME,
    port: config.CHANNEL_PORT,
    logger,
    handler: createChannelMessagesHandler({
      pool,
      logger,
      users: userDirectoryClient(registryUrl, config),
    }),
    tls: { cert: readFileSync(cert), key: readFileSync(key), ca: readFileSync(ca) },
  });
}

function runningOf(
  http: { port: number; close(): Promise<void> },
  channelHttp: { close(): Promise<void> } | undefined,
  pool: { end(): Promise<void> },
): Running {
  return {
    port: http.port,
    close: async () => {
      await channelHttp?.close();
      await http.close();
      await pool.end();
    },
  };
}

async function startFull(config: FullConfig, logger: Logger): Promise<Running> {
  checkPeerUrls({ REGISTRY_URL: config.REGISTRY_URL }, logger);
  const pool = createPool(config.DATABASE_URL);
  const handler = buildHandler(config, logger, pool);
  const http = await startHttpServer({
    service: SERVICE_NAME,
    port: config.PORT,
    logger,
    handler,
  }).catch(async (err: unknown) => {
    await pool.end();
    throw err;
  });
  const channelHttp = await startChannel(config, logger, pool).catch(async (err: unknown) => {
    await http.close();
    await pool.end();
    throw err;
  });
  return runningOf(http, channelHttp, pool);
}

/**
 * Start event-ingestion: /healthz plus POST /v1/messages when fully configured.
 * @param config - parsed service configuration.
 * @returns the running server handle.
 */
export async function start(config: Config): Promise<Running> {
  const logger = createLogger(SERVICE_NAME, config.LOG_LEVEL);
  if (isFull(config)) return startFull(config, logger);
  logger.warn('database/OIDC/registry not configured; POST /v1/messages disabled');
  return startHttpServer({ service: SERVICE_NAME, port: config.PORT, logger, handler: notFound });
}

await runAsMain(import.meta.url, () => start(loadConfig(configSchema)));
