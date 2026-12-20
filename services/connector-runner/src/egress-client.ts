import { request, type ClientRequest, type IncomingMessage, type RequestOptions } from 'node:http';

export const EXECUTION_TOKEN_HEADER = 'x-execution-token';

export const DEFAULT_MAX_BYTES = 2_097_152;
export const DEFAULT_TIMEOUT_MS = 30_000;

export interface EgressInit {
  method?: string;
  headers?: Record<string, string>;
  body?: string | Uint8Array;
  maxBytes?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface EgressResponse {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
}

export class ResponseTooLargeError extends Error {
  readonly reason = 'response_too_large';
  constructor(readonly maxBytes: number) {
    super(`response_too_large (> ${String(maxBytes)} bytes)`);
    this.name = 'ResponseTooLargeError';
  }
}

export class EgressTimeoutError extends Error {
  readonly reason = 'timeout';
  constructor() {
    super('timeout');
    this.name = 'EgressTimeoutError';
  }
}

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
