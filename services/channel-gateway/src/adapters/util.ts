import { timingSafeEqual } from 'node:crypto';
import type { WebhookRequest } from './types.js';

/**
 * Constant-time string comparison.
 * @param a - first value.
 * @param b - second value.
 * @returns true when equal.
 */
export function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/**
 * First value of a request header (name must be lower-case).
 * @param req - the request.
 * @param name - header name.
 */
export function header(req: WebhookRequest, name: string): string | undefined {
  const value = req.headers[name];
  return Array.isArray(value) ? value[0] : value;
}

function parseMultipart(text: string, boundary: string): Record<string, string> {
  const fields: Record<string, string> = {};
  for (const part of text.split(`--${boundary}`)) {
    const split = part.indexOf('\r\n\r\n');
    if (split < 0) continue;
    const head = part.slice(0, split);
    const name = /name="([^"]+)"/i.exec(head)?.[1];
    if (name === undefined || /filename=/i.test(head)) continue;
    fields[name] = part.slice(split + '\r\n\r\n'.length).replace(/\r\n$/, '');
  }
  return fields;
}

/**
 * Decode a urlencoded or multipart/form-data body into text fields (files are skipped).
 * @param contentType - request content-type.
 * @param raw - raw body.
 */
export function parseForm(contentType: string | undefined, raw: Buffer): Record<string, string> {
  const text = raw.toString('utf8');
  const boundary = /boundary="?([^";]+)"?/i.exec(contentType ?? '')?.[1];
  if (boundary === undefined || contentType?.includes('multipart/form-data') !== true) {
    return Object.fromEntries(new URLSearchParams(text));
  }
  return parseMultipart(text, boundary);
}

/** Convert milliseconds to seconds. */
export const MS_PER_SECOND = 1000;

/** Global fetch signature, injectable in tests. */
export type FetchFn = typeof fetch;
