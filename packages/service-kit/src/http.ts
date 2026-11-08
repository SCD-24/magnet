import { createServer } from 'node:http';
import type { IncomingMessage, RequestListener, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createServer as createTlsServer } from 'node:https';
import type { Duplex } from 'node:stream';
import type { Logger } from './logger.js';
import type { ApiErrorBody } from '@magnet/api-contract';
import { socketSpiffeId } from './grpc.js';
import { assertInsecureDevAuthAllowed, insecureDevAuthEnabled } from './insecure-dev-auth.js';

const HTTP_OK = 200;
const HTTP_NO_CONTENT = 204;
/** HTTP status for a request body over the size limit. */
export const HTTP_PAYLOAD_TOO_LARGE = 413;
const HTTP_FORBIDDEN = 403;
const HTTP_INTERNAL_ERROR = 500;
const HEALTH_PATH = '/healthz';
const DEFAULT_HOST = '0.0.0.0';
const JSON_TYPE = { 'content-type': 'application/json' };

/** mTLS material for the HTTP server. */
export interface HttpTlsOptions {
  cert: string | Buffer;
  key: string | Buffer;
  ca: string | Buffer;
}

/** Options for {@link startHttpServer}. */
export interface HttpServerOptions {
  service: string;
  port: number;
  host?: string;
  logger: Logger;
  handler: RequestListener;
  onUpgrade?: (req: IncomingMessage, socket: Duplex, head: Buffer) => void;
  /** When set, serve HTTPS and require a client certificate signed by `ca`. */
  tls?: HttpTlsOptions;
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
 * Send a contract error body `{ ...extra, code, message }`; `code` and
 * `message` always win over same-named keys in `extra`.
 * @param res - the response.
 * @param status - HTTP status.
 * @param code - machine-readable snake_case code.
 * @param message - human-readable message.
 * @param extra - optional detail fields.
 */
export function sendError(
  res: ServerResponse,
  status: number,
  code: string,
  message: string,
  extra?: Record<string, unknown>,
): void {
  sendJson(res, status, { ...extra, code, message } satisfies ApiErrorBody);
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
 * Read a JSON request body, answering 413 itself when it is too large.
 * Resolves to the parsed value; `undefined` when the body is not valid JSON
 * (including empty, and a literal JSON `null`); `null` when the body exceeded
 * `maxBytes` and a 413 `payload_too_large` response has already been sent.
 * Any other error (e.g. a stream error) is rethrown.
 * @param req - the request.
 * @param res - the response; receives the 413 when the body is too large.
 * @param maxBytes - size limit.
 */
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

/**
 * Apply CORS headers for a single allowed origin.
 * @param methods - methods advertised on preflight; defaults to GET,POST,OPTIONS.
 * @returns true when the request was a preflight and has been answered.
 */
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

/**
 * SPIFFE ID from the URI SAN of the request's verified client certificate.
 * @param req - the request.
 * @returns the SPIFFE URI, or undefined without a client certificate.
 */
export function httpPeerSpiffeId(req: IncomingMessage): string | undefined {
  return socketSpiffeId(req.socket);
}

/**
 * Require the calling peer's SPIFFE ID to be in `allowed` (full SPIFFE IDs, as for gRPC).
 * Without a peer identity this is denied unless MAGNET_INSECURE_DEV_AUTH=1 is set.
 * Note: assertInsecureDevAuthAllowed (refusal when NODE_ENV=production) runs only in startHttpServer,
 * so other entry points get this fail-closed caller check but not the production refusal.
 * @param req - the request.
 * @param res - the response; a 403 JSON body is written when denied.
 * @param allowed - permitted SPIFFE IDs.
 * @returns true when the caller is allowed.
 */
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

/**
 * Start an HTTP server answering GET /healthz and delegating everything else to `handler`.
 * @param options - service, port (0 for ephemeral), host, logger, handler, optional upgrade hook.
 * @returns the bound port and a close function.
 */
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
