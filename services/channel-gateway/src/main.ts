import {
  checkPeerUrls,
  createLogger,
  loadConfig,
  runAsMain,
  spiffeId,
  startHttpServer,
} from '@magnet/service-kit';
import type { HttpServer } from '@magnet/service-kit';
import type { AdapterMap } from './adapters/types.js';
import { createClients, loadTls } from './clients.js';
import { configSchema } from './config.js';
import type { Config } from './config.js';
import { HTTP_NOT_FOUND } from './http-utils.js';
import { createInternalHandler, createWebhookHandler } from './server.js';
import type { InboundHandler, NotifyHandler } from './server.js';
import { buildAdapters, buildHandlers } from './wiring.js';

const SERVICE_NAME = 'channel-gateway';
const DEFAULT_CALLERS = [spiffeId('agent-runtime')];

/** Injectable collaborators of the gateway. */
export interface GatewayDeps {
  adapters?: AdapterMap;
  /** SPIFFE ids allowed to call /internal/notify (default: agent-runtime). */
  allowedCallers?: readonly string[];
  inbound?: InboundHandler;
  notify?: NotifyHandler;
}

/** Handle to the running gateway. */
export interface Gateway {
  port: number;
  /** Bound port of the internal mTLS server, when started. */
  internalPort?: number;
  close(): Promise<void>;
}

async function startInternal(
  config: Config,
  deps: GatewayDeps & { notify: NotifyHandler },
  tls: ReturnType<typeof loadTls>,
): Promise<HttpServer | undefined> {
  if (tls === undefined) return undefined;
  return startHttpServer({
    service: SERVICE_NAME,
    port: config.INTERNAL_PORT,
    logger: createLogger(SERVICE_NAME, config.LOG_LEVEL),
    tls,
    handler: createInternalHandler({
      allowedCallers: deps.allowedCallers ?? DEFAULT_CALLERS,
      notify: deps.notify,
    }),
  });
}

/**
 * The service logger, after the gRPC peer URL settings pass `checkPeerUrls` (http:// warns, and
 * is refused when NODE_ENV is production). INGESTION_URL is plain HTTP and is not checked.
 * @param config - parsed service configuration.
 * @throws Error naming an http:// setting when NODE_ENV is production.
 */
function checkedLogger(config: Config): ReturnType<typeof createLogger> {
  const logger = createLogger(SERVICE_NAME, config.LOG_LEVEL);
  checkPeerUrls({ REGISTRY_URL: config.REGISTRY_URL, GUARD_URL: config.GUARD_URL }, logger);
  return logger;
}

/**
 * Start channel-gateway: the public webhook server and, with GATEWAY_TLS_* set, the internal mTLS server.
 * @param config - parsed service configuration.
 * @param deps - adapters and handlers (defaults: none enabled).
 * @returns the running gateway handle.
 */
export async function start(config: Config, deps: GatewayDeps = {}): Promise<Gateway> {
  const logger = checkedLogger(config);
  const tls = loadTls(config);
  const adapters = deps.adapters ?? buildAdapters(config, logger);
  const built = buildHandlers(config, createClients(config, tls), adapters, logger);
  const inbound: InboundHandler = deps.inbound ?? built.inbound;
  const notify: NotifyHandler = deps.notify ?? built.notify;
  const webhooks = createWebhookHandler({ adapters, inbound, logger });
  const handler: typeof webhooks = (req, res) => {
    if (req.url?.startsWith('/channels/')) return webhooks(req, res);
    res.writeHead(HTTP_NOT_FOUND, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ code: 'not_found', message: 'not found' }));
  };
  const pub = await startHttpServer({ service: SERVICE_NAME, port: config.PORT, logger, handler });
  const internal = await startInternal(config, { ...deps, notify }, tls).catch(
    async (err: unknown) => {
      await pub.close();
      throw err;
    },
  );
  const close = async (): Promise<void> => {
    await Promise.all([pub.close(), internal?.close()]);
  };
  return { port: pub.port, internalPort: internal?.port, close };
}

await runAsMain(import.meta.url, () => start(loadConfig(configSchema)));
