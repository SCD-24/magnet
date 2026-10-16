import { createServer } from 'node:http';
import type { RequestListener } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Logger } from './logger.js';
import { sendError, sendJson } from './http.js';

const HTTP_OK = 200;
const HTTP_NOT_FOUND = 404;
const HEALTH_PATH = '/healthz';
const DEFAULT_HOST = '0.0.0.0';

/** Options for {@link startHealthServer}. */
export interface HealthServerOptions {
  service: string;
  port: number;
  host?: string;
  logger: Logger;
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
  const { service, port, host = DEFAULT_HOST, logger } = options;
  const server = createServer(handler(service));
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

function handler(service: string): RequestListener {
  return (req, res) => {
    const path = (req.url ?? '').split('?')[0];
    if (req.method === 'GET' && path === HEALTH_PATH) {
      sendJson(res, HTTP_OK, { status: 'ok', service });
      return;
    }
    sendError(res, HTTP_NOT_FOUND, 'not_found', 'not found');
  };
}
