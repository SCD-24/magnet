/**
 * The lease request (lease contract): `POST {MAGNET_LICENSE_SERVER_URL}/v1/leases` with
 * `{key, instance_id}`, answered `200 {response: <compact JWS>}` for every decision. The answer is
 * verified with service-kit's `verifyLeaseToken` (compiled-in public keys, by `kid`). Anything else
 * - a network error, a timeout, a non-200 status (a redirect is never followed), a body over
 * {@link LEASE_RESPONSE_MAX_BYTES}, a body that is not the contract's JSON, a refused token - is a
 * failure the caller treats like a network error, never as a revocation. Nothing here logs; the
 * caller logs the outcome only, never the key or the token.
 */
import http from 'node:http';
import https from 'node:https';
import { verifyLeaseToken } from '@magnet/service-kit';
import type { LeaseDecision, LeaseTokenFailure, VerifyLeaseOptions } from '@magnet/service-kit';

/** Path of the lease request under the configured base URL. */
export const LEASES_PATH = '/v1/leases';
/** Timeout of the whole request, body included. */
export const LEASE_REQUEST_TIMEOUT_MS = 10_000;
/** Largest answer body read; a real answer is well under 2 KB. */
export const LEASE_RESPONSE_MAX_BYTES = 16_384;

const HTTP_OK = 200;

/** Why there is no usable answer. Each one means: keep the current lease, retry later. */
export type LeaseRequestFailure =
  'network' | 'timeout' | 'http_status' | 'bad_response' | LeaseTokenFailure;

/** Result of {@link requestLease}. `kid` and `token` are for the store only; never log them. */
export type LeaseAnswer =
  | { ok: true; decision: LeaseDecision; token: string; kid: string }
  | { ok: false; error: LeaseRequestFailure; httpStatus?: number };

/** What the HTTP client returns: the status and the body, read up to the size limit. */
export interface BodyResult {
  status: number;
  body: string;
}

/**
 * Posts JSON and resolves with the status and body. Rejects with `code: 'ETIMEDOUT'` on timeout
 * and `code: 'ETOOBIG'` for a body over the limit.
 */
export type PostForBody = (url: URL, body: string) => Promise<BodyResult>;

/** Input of {@link requestLease}. */
export interface LeaseRequest {
  /** The lease endpoint, from {@link leaseEndpointOf}. */
  endpoint: URL;
  /** The normalised key; sent, never logged. */
  key: string;
  /** key_id of `key`: the answer must be for it. */
  keyId: string;
  /** runtime.instance.instance_id: the answer must be for it. */
  instanceId: string;
  post: PostForBody;
  /** Test-only key map override; never set in application code. */
  verify?: VerifyLeaseOptions | undefined;
}

/**
 * The lease endpoint for MAGNET_LICENSE_SERVER_URL: `https:` (or `http:` outside production), a
 * host, no user name or password, then {@link LEASES_PATH} under its path. Anything else is
 * undefined, so a typo never becomes a plaintext send in production.
 * @param raw - MAGNET_LICENSE_SERVER_URL; unset or blank means no license server.
 * @param nodeEnv - `process.env.NODE_ENV`.
 */
export function leaseEndpointOf(
  raw: string | undefined,
  nodeEnv: string | undefined,
): URL | undefined {
  if (raw === undefined || raw.trim() === '') return undefined;
  let base: URL;
  try {
    base = new URL(raw.trim());
  } catch {
    return undefined;
  }
  const allowed =
    base.protocol === 'https:' || (base.protocol === 'http:' && nodeEnv !== 'production');
  if (!allowed || base.hostname === '' || base.username !== '' || base.password !== '') {
    return undefined;
  }
  return new URL(`${base.pathname.replace(/\/+$/, '')}${LEASES_PATH}`, base.origin);
}

/** The `response` string of a contract answer body, or undefined. */
function responseOf(body: string): string | undefined {
  try {
    const json: unknown = JSON.parse(body);
    if (typeof json !== 'object' || json === null || Array.isArray(json)) return undefined;
    const response = (json as Record<string, unknown>)['response'];
    return typeof response === 'string' ? response : undefined;
  } catch {
    return undefined;
  }
}

/** The `kid` of a token that already verified (so its header is well formed). */
function kidOf(token: string): string {
  const header = JSON.parse(Buffer.from(token.split('.')[0] ?? '', 'base64url').toString('utf8'));
  return String((header as { kid?: unknown }).kid);
}

/** Map a transport error to a failure. */
function transportFailure(err: unknown): LeaseAnswer {
  const code = (err as { code?: unknown } | null)?.code;
  if (code === 'ETIMEDOUT') return { ok: false, error: 'timeout' };
  return { ok: false, error: code === 'ETOOBIG' ? 'bad_response' : 'network' };
}

/**
 * Make one lease request and verify the answer. Never throws.
 * @param r - endpoint, key, expected ids, HTTP client.
 * @returns the verified decision with its raw token, or the failure.
 */
export async function requestLease(r: LeaseRequest): Promise<LeaseAnswer> {
  let reply: BodyResult;
  try {
    reply = await r.post(r.endpoint, JSON.stringify({ key: r.key, instance_id: r.instanceId }));
  } catch (err) {
    return transportFailure(err);
  }
  if (reply.status !== HTTP_OK)
    return { ok: false, error: 'http_status', httpStatus: reply.status };
  const token = responseOf(reply.body);
  if (token === undefined) return { ok: false, error: 'bad_response' };
  const verified = await verifyLeaseToken(
    token,
    { keyId: r.keyId, instanceId: r.instanceId },
    r.verify,
  );
  if (!verified.ok) return { ok: false, error: verified.reason };
  return { ok: true, decision: verified.decision, token, kid: kidOf(token) };
}

/** The transports of {@link postJsonForBody}, by protocol (test seam). */
export interface Transports {
  http: typeof http.request;
  https: typeof https.request;
}

/**
 * The HTTP client: no redirects (a 3xx is returned as its status), one timeout over the whole
 * exchange, and the body read only up to {@link LEASE_RESPONSE_MAX_BYTES}.
 * @param transports - `http.request` / `https.request` in production.
 */
export function postJsonForBody(
  transports: Transports = { http: http.request, https: https.request },
): PostForBody {
  return (url, body) => {
    const transport = url.protocol === 'https:' ? transports.https : transports.http;
    const req = transport(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) },
    });
    return exchange(req, body);
  };
}

/** Error with a `code`, as the transports raise them. */
const coded = (message: string, code: string): Error => Object.assign(new Error(message), { code });

/**
 * Collect the body of `res` up to the size limit.
 * @param res - the response.
 * @param fail - called with ETOOBIG over the limit, or with a stream error.
 * @param done - called with the status and the body at the end.
 */
function readBounded(
  res: http.IncomingMessage,
  fail: (err: Error) => void,
  done: (result: BodyResult) => void,
): void {
  const chunks: Buffer[] = [];
  let size = 0;
  res.on('data', (chunk: Buffer) => {
    size += chunk.length;
    if (size > LEASE_RESPONSE_MAX_BYTES) return fail(coded('lease answer too large', 'ETOOBIG'));
    chunks.push(chunk);
  });
  res.on('end', () =>
    done({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }),
  );
  res.on('error', fail);
}

/** Send `body` on `req` and resolve with the status and the bounded body. */
function exchange(req: http.ClientRequest, body: string): Promise<BodyResult> {
  return new Promise<BodyResult>((resolve, reject) => {
    const fail = (err: Error): void => {
      clearTimeout(timer);
      reject(err);
      req.destroy();
    };
    const timer = setTimeout(
      () => fail(coded('lease request timed out', 'ETIMEDOUT')),
      LEASE_REQUEST_TIMEOUT_MS,
    );
    const done = (result: BodyResult): void => {
      clearTimeout(timer);
      resolve(result);
    };
    req.on('response', (res) => readBounded(res, fail, done));
    req.on('error', fail);
    req.end(body);
  });
}
