import { createServer } from 'node:http';
import type { RequestListener } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Logger } from './logger.js';
import { sendError, sendJson } from './http.js';

const HTTP_OK = 200;
const HTTP_NOT_FOUND = 404;
const HTTP_UNAVAILABLE = 503;
const HEALTH_PATH = '/healthz';
const DEFAULT_HOST = '0.0.0.0';

/** Options for {@link startHealthServer}. */
export interface HealthServerOptions {
  service: string;
  port: number;
  host?: string;
  logger: Logger;
  /**
   * Why the service cannot do its job, or undefined when it can. While it returns a reason,
   * GET /healthz answers 503 `{status: 'not_ready', service, reason}` so orchestrators and
   * `docker compose ps` show the service unhealthy instead of silently healthy.
   */
  notReady?: () => string | undefined;
}

/** Handle to a running health server. */
export interface HealthServer {
  port: number;
  close(): Promise<void>;
}

/**
 * Start an HTTP server answering GET /healthz.
 * @param options - service name, port (0 for ephemeral), host and logger.
 * @returns the bound port and a close function.
 */
export function startHealthServer(options: HealthServerOptions): Promise<HealthServer> {
  const { service, port, host = DEFAULT_HOST, logger, notReady } = options;
  const server = createServer(handler(service, notReady));
  const close = (): Promise<void> =>
    new Promise((done, fail) => server.close((err) => (err ? fail(err) : done())));
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      const bound = (server.address() as AddressInfo).port;
      logger.info({ port: bound }, 'health server listening');
      resolve({ port: bound, close });
    });
  });
}

function handler(service: string, notReady?: () => string | undefined): RequestListener {
  return (req, res) => {
    const path = (req.url ?? '').split('?')[0];
    if (req.method === 'GET' && path === HEALTH_PATH) {
      const reason = notReady?.();
      if (reason === undefined) sendJson(res, HTTP_OK, { status: 'ok', service });
      else sendJson(res, HTTP_UNAVAILABLE, { status: 'not_ready', service, reason });
      return;
    }
    sendError(res, HTTP_NOT_FOUND, 'not_found', 'not found');
  };
}
