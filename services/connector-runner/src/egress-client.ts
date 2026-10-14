import { request, type IncomingMessage, type RequestOptions } from 'node:http';

/** Header carrying the signed execution token to the egress proxy. */
export const EXECUTION_TOKEN_HEADER = 'x-execution-token';

/** Request options accepted by {@link egressFetch}. */
export interface EgressInit {
  method?: string;
  headers?: Record<string, string>;
  body?: string | Uint8Array;
}

/** Response returned by {@link egressFetch}. */
export interface EgressResponse {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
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
 * @param proxyUrl - egress proxy base URL.
 * @param token - signed execution token.
 * @param url - absolute target URL.
 * @param init - method, headers and body.
 * @returns status, headers and body of the proxied response.
 */
export function egressFetch(
  proxyUrl: string,
  token: string,
  url: string,
  init: EgressInit = {},
): Promise<EgressResponse> {
  const options = proxyRequestOptions(proxyUrl, token, url, init);
  return new Promise((resolve, reject) => {
    const req = request(options, (res) => collectResponse(res, resolve, reject));
    req.on('error', reject);
    req.end(init.body);
  });
}

function collectResponse(
  res: IncomingMessage,
  resolve: (r: EgressResponse) => void,
  reject: (e: Error) => void,
): void {
  const chunks: Buffer[] = [];
  res.on('data', (c: Buffer) => chunks.push(c));
  res.on('error', reject);
  res.on('end', () =>
    resolve({
      status: res.statusCode ?? 0,
      headers: res.headers,
      body: Buffer.concat(chunks),
    }),
  );
}
