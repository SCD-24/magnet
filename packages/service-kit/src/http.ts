import { createServer } from 'node:http';
import type { IncomingMessage, RequestListener, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createServer as createTlsServer } from 'node:https';
import type { Duplex } from 'node:stream';
import type { Logger } from './logger.js';
import type { ApiErrorBody } from '@magnet/api-contract';
import { socketSpiffeId } from './grpc.js';
import { assertInsecureDevAuthAllowed, insecureDevAuthEnabled } from './insecure-dev-auth.js';

export const HTTP_OK = 200;
export const HTTP_CREATED = 201;
export const HTTP_ACCEPTED = 202;
export const HTTP_NO_CONTENT = 204;
export const HTTP_BAD_REQUEST = 400;
export const HTTP_UNAUTHORIZED = 401;
export const HTTP_FORBIDDEN = 403;
export const HTTP_NOT_FOUND = 404;
export const HTTP_CONFLICT = 409;
export const HTTP_PAYLOAD_TOO_LARGE = 413;
export const HTTP_UNPROCESSABLE = 422;
export const HTTP_TOO_MANY_REQUESTS = 429;
export const HTTP_INTERNAL_ERROR = 500;
export const HTTP_BAD_GATEWAY = 502;
export const HTTP_UNAVAILABLE = 503;
const HEALTH_PATH = '/healthz';
const DEFAULT_HOST = '0.0.0.0';
const JSON_TYPE = { 'content-type': 'application/json' };

export interface HttpTlsOptions {
  cert: string | Buffer;
  key: string | Buffer;
  ca: string | Buffer;
}

export interface HttpServerOptions {
  service: string;
  port: number;
  host?: string;
  logger: Logger;
  handler: RequestListener;
  onUpgrade?: (req: IncomingMessage, socket: Duplex, head: Buffer) => void;
  tls?: HttpTlsOptions;
}

export interface HttpServer {
  port: number;
  close(): Promise<void>;
}

export class BodyTooLargeError extends Error {
  readonly status = HTTP_PAYLOAD_TOO_LARGE;
  constructor() {
    super('request body too large');
  }
}

export function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, JSON_TYPE);
  res.end(JSON.stringify(body));
}

export function sendError(
  res: ServerResponse,
  status: number,
  code: string,
  message: string,
  extra?: Record<string, unknown>,
): void {
  sendJson(res, status, { ...extra, code, message } satisfies ApiErrorBody);
}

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

export async function readJsonOr413(
  req: IncomingMessage,
  res: ServerResponse,
  maxBytes: number,
): Promise<unknown> {
  try {
    return (await readJsonBody(req, maxBytes)) ?? undefined;
  } catch (err) {
    if (err instanceof SyntaxError) return undefined;
    if (!(err instanceof BodyTooLargeError)) throw err;
    sendError(res, HTTP_PAYLOAD_TOO_LARGE, 'payload_too_large', 'request body too large');
    return null;
  }
}

export function applyCors(
  req: IncomingMessage,
  res: ServerResponse,
  origin: string,
  methods = 'GET,POST,OPTIONS',
): boolean {
  if (req.headers.origin === origin) {
    res.setHeader('access-control-allow-origin', origin);
    res.setHeader('vary', 'origin');
    res.setHeader('access-control-expose-headers', 'etag,content-disposition');
  }
  if (req.method !== 'OPTIONS') return false;
  res.setHeader('access-control-allow-methods', methods);
  res.setHeader(
    'access-control-allow-headers',
    'authorization,content-type,idempotency-key,if-match,if-none-match',
  );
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
  if (tooLarge)
    sendError(res, HTTP_PAYLOAD_TOO_LARGE, 'payload_too_large', 'request body too large');
  else sendError(res, HTTP_INTERNAL_ERROR, 'internal_error', 'internal server error');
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

export function httpPeerSpiffeId(req: IncomingMessage): string | undefined {
  return socketSpiffeId(req.socket);
}

export function requireHttpCaller(
  req: IncomingMessage,
  res: ServerResponse,
  allowed: readonly string[],
): boolean {
  const peer = httpPeerSpiffeId(req);
  if (peer === undefined ? insecureDevAuthEnabled() : allowed.includes(peer)) {
    return true;
  }
  sendError(res, HTTP_FORBIDDEN, 'caller_not_allowed', 'caller not allowed');
  return false;
}

function createHttpServer(options: HttpServerOptions): ReturnType<typeof createServer> {
  const listener = wrap(options.service, options.logger, options.handler);
  const { tls } = options;
  if (tls === undefined) return createServer(listener);
  return createTlsServer(
    { cert: tls.cert, key: tls.key, ca: tls.ca, requestCert: true, rejectUnauthorized: true },
    listener,
  );
}

export function startHttpServer(options: HttpServerOptions): Promise<HttpServer> {
  const { service, port, host = DEFAULT_HOST, logger, onUpgrade } = options;
  assertInsecureDevAuthAllowed(logger);
  const server = createHttpServer(options);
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
