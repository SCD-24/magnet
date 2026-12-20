import http from 'node:http';
import https from 'node:https';
import { verifyLeaseToken } from '@magnet/service-kit';
import type { LeaseDecision, LeaseTokenFailure, VerifyLeaseOptions } from '@magnet/service-kit';

export const LEASES_PATH = '/v1/leases';
export const LEASE_REQUEST_TIMEOUT_MS = 10_000;
export const LEASE_RESPONSE_MAX_BYTES = 16_384;

const HTTP_OK = 200;

export type LeaseRequestFailure =
  'network' | 'timeout' | 'http_status' | 'bad_response' | LeaseTokenFailure;

export type LeaseAnswer =
  | { ok: true; decision: LeaseDecision; token: string; kid: string }
  | { ok: false; error: LeaseRequestFailure; httpStatus?: number };

export interface BodyResult {
  status: number;
  body: string;
}

export type PostForBody = (url: URL, body: string) => Promise<BodyResult>;

export interface LeaseRequest {
  endpoint: URL;
  key: string;
  keyId: string;
  instanceId: string;
  post: PostForBody;
  verify?: VerifyLeaseOptions | undefined;
}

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

function kidOf(token: string): string {
  const header = JSON.parse(Buffer.from(token.split('.')[0] ?? '', 'base64url').toString('utf8'));
  return String((header as { kid?: unknown }).kid);
}

function transportFailure(err: unknown): LeaseAnswer {
  const code = (err as { code?: unknown } | null)?.code;
  if (code === 'ETIMEDOUT') return { ok: false, error: 'timeout' };
  return { ok: false, error: code === 'ETOOBIG' ? 'bad_response' : 'network' };
}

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

export interface Transports {
  http: typeof http.request;
  https: typeof https.request;
}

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

const coded = (message: string, code: string): Error => Object.assign(new Error(message), { code });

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
