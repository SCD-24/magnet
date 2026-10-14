import { createServer } from 'node:http';
import type { IncomingMessage, RequestListener, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Duplex } from 'node:stream';
import type { Logger } from './logger.js';

const HTTP_OK = 200;
const HTTP_NO_CONTENT = 204;
const HTTP_PAYLOAD_TOO_LARGE = 413;
const HTTP_INTERNAL_ERROR = 500;
const HEALTH_PATH = '/healthz';
const DEFAULT_HOST = '0.0.0.0';
const JSON_TYPE = { 'content-type': 'application/json' };

/** Options for {@link startHttpServer}. */
export interface HttpServerOptions {
  service: string;
  port: number;
  host?: string;
  logger: Logger;
  handler: RequestListener;
  onUpgrade?: (req: IncomingMessage, socket: Duplex, head: Buffer) => void;
}

/** Handle to a running HTTP server. */
export interface HttpServer {
  port: number;
  close(): Promise<void>;
}

/** Error thrown by {@link readJsonBody} when the body exceeds the limit. */
export class BodyTooLargeError extends Error {
  readonly status = HTTP_PAYLOAD_TOO_LARGE;
  constructor() {
    super('request body too large');
  }
}

/** Send a JSON response. */
export function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, JSON_TYPE);
  res.end(JSON.stringify(body));
}

/**
 * Read and parse a JSON request body.
 * @param req - the request.
 * @param maxBytes - size limit; exceeding it rejects with {@link BodyTooLargeError}.
 */
export async function readJsonBody(req: IncomingMessage, maxBytes: number): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = chunk as Buffer;
    size += buf.length;
    if (size > maxBytes) throw new BodyTooLargeError();
    chunks.push(buf);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

/**
 * Apply CORS headers for a single allowed origin.
 * @returns true when the request was a preflight and has been answered.
 */
export function applyCors(req: IncomingMessage, res: ServerResponse, origin: string): boolean {
  if (req.headers.origin === origin) {
    res.setHeader('access-control-allow-origin', origin);
    res.setHeader('vary', 'origin');
  }
  if (req.method !== 'OPTIONS') return false;
  res.setHeader('access-control-allow-methods', 'GET,POST,OPTIONS');
  res.setHeader('access-control-allow-headers', 'authorization,content-type');
  res.writeHead(HTTP_NO_CONTENT);
  res.end();
  return true;
}

function failRequest(res: ServerResponse, logger: Logger, err: unknown): void {
  const tooLarge = err instanceof BodyTooLargeError;
  if (!tooLarge) logger.error({ event: 'http.handler_error', err: String(err) }, 'handler failed');
  if (res.headersSent) {
    res.end();
    return;
  }
  const status = tooLarge ? HTTP_PAYLOAD_TOO_LARGE : HTTP_INTERNAL_ERROR;
  sendJson(res, status, { error: tooLarge ? 'payload_too_large' : 'internal_error' });
}

function wrap(service: string, logger: Logger, inner: RequestListener): RequestListener {
  return (req, res) => {
    const path = (req.url ?? '').split('?')[0];
    if (req.method === 'GET' && path === HEALTH_PATH) {
      sendJson(res, HTTP_OK, { status: 'ok', service });
      return;
    }
    try {
      const result: unknown = inner(req, res);
      if (result instanceof Promise) result.catch((err: unknown) => failRequest(res, logger, err));
    } catch (err) {
      failRequest(res, logger, err);
    }
  };
}

/**
 * Start an HTTP server answering GET /healthz and delegating everything else to `handler`.
 * @param options - service, port (0 for ephemeral), host, logger, handler, optional upgrade hook.
 * @returns the bound port and a close function.
 */
export function startHttpServer(options: HttpServerOptions): Promise<HttpServer> {
  const { service, port, host = DEFAULT_HOST, logger, handler, onUpgrade } = options;
  const server = createServer(wrap(service, logger, handler));
  if (onUpgrade) server.on('upgrade', onUpgrade);
  const close = (): Promise<void> =>
    new Promise((done, fail) => server.close((err) => (err ? fail(err) : done())));
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      const bound = (server.address() as AddressInfo).port;
      logger.info({ service, port: bound }, 'http server listening');
      resolve({ port: bound, close });
    });
  });
}
