import { createHash, createHmac } from 'node:crypto';

/** Credentials and endpoint needed to sign a request. */
export interface S3SignConfig {
  endpoint: string;
  accessKey: string;
  secretKey: string;
  /** Signing region; MinIO accepts any value. Defaults to `us-east-1`. */
  region?: string | undefined;
}

const HEX_RADIX = 16;
const DAY_LENGTH = 8;
const SIGNED_HEADERS = 'host;x-amz-content-sha256;x-amz-date';

/**
 * Hex SHA-256 digest.
 * @param data - bytes or text to hash.
 */
export const sha256Hex = (data: string | Uint8Array): string =>
  createHash('sha256').update(data).digest('hex');

const hmac = (key: string | Buffer, data: string): Buffer =>
  createHmac('sha256', key).update(data).digest();

/**
 * RFC 3986 percent-encoding of one path segment, as SigV4 requires.
 * @param s - raw segment.
 */
export const encodeSegment = (s: string): string =>
  encodeURIComponent(s).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(HEX_RADIX).toUpperCase()}`,
  );

function canonicalRequest(
  method: string,
  path: string,
  host: string,
  hash: string,
  amzDate: string,
): string {
  const headers = `host:${host}\nx-amz-content-sha256:${hash}\nx-amz-date:${amzDate}\n`;
  return [method, path, '', headers, SIGNED_HEADERS, hash].join('\n');
}

function signature(cfg: S3SignConfig, amzDate: string, canonical: string): string {
  const day = amzDate.slice(0, DAY_LENGTH);
  const region = cfg.region ?? 'us-east-1';
  const scope = `${day}/${region}/s3/aws4_request`;
  const toSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256Hex(canonical)].join('\n');
  const kDate = hmac(`AWS4${cfg.secretKey}`, day);
  const key = hmac(hmac(hmac(kDate, region), 's3'), 'aws4_request');
  return createHmac('sha256', key).update(toSign).digest('hex');
}

/**
 * Sign one request with AWS Signature Version 4 (header form, path-style, no query string).
 * @param cfg - credentials, region and endpoint.
 * @param method - HTTP method.
 * @param path - already-encoded absolute path.
 * @param payloadHash - hex SHA-256 of the body.
 * @param now - signing time.
 * @returns the headers to send.
 */
export function signRequest(
  cfg: S3SignConfig,
  method: string,
  path: string,
  payloadHash: string,
  now: Date,
): Record<string, string> {
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const canonical = canonicalRequest(
    method,
    path,
    new URL(cfg.endpoint).host,
    payloadHash,
    amzDate,
  );
  const scope = `${amzDate.slice(0, DAY_LENGTH)}/${cfg.region ?? 'us-east-1'}/s3/aws4_request`;
  const sig = signature(cfg, amzDate, canonical);
  return {
    'x-amz-date': amzDate,
    'x-amz-content-sha256': payloadHash,
    authorization: `AWS4-HMAC-SHA256 Credential=${cfg.accessKey}/${scope}, SignedHeaders=${SIGNED_HEADERS}, Signature=${sig}`,
  };
}
