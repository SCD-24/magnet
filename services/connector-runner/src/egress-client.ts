import { request, type ClientRequest, type IncomingMessage, type RequestOptions } from 'node:http';

/** Header carrying the signed execution token to the egress proxy. */
export const EXECUTION_TOKEN_HEADER = 'x-execution-token';

/** Default cap on a proxied response body (2 MiB). */
export const DEFAULT_MAX_BYTES = 2_097_152;
/** Default request idle timeout in milliseconds. */
export const DEFAULT_TIMEOUT_MS = 30_000;

/** Request options accepted by {@link egressFetch}. */
export interface EgressInit {
  method?: string;
  headers?: Record<string, string>;
  body?: string | Uint8Array;
  /** Abort and reject with {@link ResponseTooLargeError} once the body exceeds this many bytes. */
  maxBytes?: number;
  /** Abort and reject with {@link EgressTimeoutError} after this many idle milliseconds. */
  timeoutMs?: number;
  /** Abort the request (and its body stream) when signalled; rejects with {@link EgressTimeoutError}. */
  signal?: AbortSignal;
}

/** Response returned by {@link egressFetch}. */
export interface EgressResponse {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
}

/** Rejection of {@link egressFetch} when the body crosses `maxBytes`; reason `response_too_large`. */
export class ResponseTooLargeError extends Error {
  readonly reason = 'response_too_large';
  constructor(readonly maxBytes: number) {
    super(`response_too_large (> ${String(maxBytes)} bytes)`);
    this.name = 'ResponseTooLargeError';
  }
}

/** Rejection of {@link egressFetch} when the request times out; reason `timeout`. */
export class EgressTimeoutError extends Error {
  readonly reason = 'timeout';
  constructor() {
    super('timeout');
    this.name = 'EgressTimeoutError';
  }
}

/**
 * Rejection of {@link egressFetch} when the response stream breaks after the headers arrived
 * (e.g. the proxy aborts the transfer at its upstream total timeout); reason `aborted`.
 */
export class EgressAbortedError extends Error {
  readonly reason = 'aborted';
  constructor() {
    super('aborted');
    this.name = 'EgressAbortedError';
  }
}

const STRIPPED_HEADERS = new Set([
  'authorization',
  'proxy-authorization',
  EXECUTION_TOKEN_HEADER,
  'host',
]);

function cleanHeaders(headers: Record<string, string> | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers ?? {})) {
    if (!STRIPPED_HEADERS.has(name.toLowerCase())) out[name] = value;
  }
  return out;
}

function proxyRequestOptions(
  proxyUrl: string,
  token: string,
  url: string,
  init: EgressInit,
): RequestOptions {
  const proxy = new URL(proxyUrl);
  const target = new URL(url);
  const headers = {
    ...cleanHeaders(init.headers),
    host: target.host,
    [EXECUTION_TOKEN_HEADER]: token,
  };
  return {
    host: proxy.hostname,
    port: proxy.port,
    path: target.href,
    method: init.method ?? 'GET',
    headers,
  };
}

/**
 * Send an HTTP request through the egress proxy using absolute-form request-target.
 * Strips any Authorization header; the token is sent only as X-Execution-Token and never logged.
 * The body is streamed; crossing `maxBytes` (default 2 MiB) aborts the request and rejects with
 * {@link ResponseTooLargeError}.
 * @param proxyUrl - egress proxy base URL.
 * @param token - signed execution token.
 * @param url - absolute target URL.
 * @param init - method, headers, body, maxBytes and timeoutMs.
 * @returns status, headers and body of the proxied response.
 */
export function egressFetch(
  proxyUrl: string,
  token: string,
  url: string,
  init: EgressInit = {},
): Promise<EgressResponse> {
  const options = proxyRequestOptions(proxyUrl, token, url, init);
  const maxBytes = init.maxBytes ?? DEFAULT_MAX_BYTES;
  return new Promise((resolve, reject) => {
    let abortError: () => Error = () => new EgressAbortedError();
    const req = request(options, (res) =>
      collectResponse(req, res, maxBytes, resolve, reject, abortError),
    );
    abortError = armExpiry(req, init);
    req.on('error', reject);
    req.end(init.body);
  });
}

/** Arms the idle timeout and abort signal; returns the error a broken stream should reject with. */
function armExpiry(req: ClientRequest, init: EgressInit): () => Error {
  let timedOut = false;
  const expire = (): void => {
    timedOut = true;
    req.destroy(new EgressTimeoutError());
  };
  req.setTimeout(init.timeoutMs ?? DEFAULT_TIMEOUT_MS, expire);
  if (init.signal?.aborted === true) expire();
  init.signal?.addEventListener('abort', expire, { once: true });
  return () => (timedOut ? new EgressTimeoutError() : new EgressAbortedError());
}

function collectResponse(
  req: ClientRequest,
  res: IncomingMessage,
  maxBytes: number,
  resolve: (r: EgressResponse) => void,
  reject: (e: Error) => void,
  abortError: () => Error,
): void {
  const chunks: Buffer[] = [];
  let size = 0;
  res.on('data', (c: Buffer) => {
    size += c.length;
    if (size > maxBytes) {
      reject(new ResponseTooLargeError(maxBytes));
      req.destroy();
    } else chunks.push(c);
  });
  res.on('error', () => reject(abortError()));
  res.on('close', () => !res.complete && reject(abortError()));
  res.on('end', () =>
    resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }),
  );
}
