import type { IncomingMessage } from 'node:http';
import { BodyTooLargeError } from '@magnet/service-kit';

export const HTTP_OK = 200;
export const HTTP_BAD_REQUEST = 400;
export const HTTP_UNAUTHORIZED = 401;
export const HTTP_FORBIDDEN = 403;
export const HTTP_NOT_FOUND = 404;
export const HTTP_UNPROCESSABLE = 422;
export const HTTP_BAD_GATEWAY = 502;
export const HTTP_UNAVAILABLE = 503;
const BYTES_PER_KIB = 1024;
const MAX_BODY_KIB = 256;
/** Largest accepted webhook / notify body. */
export const MAX_BODY_BYTES = MAX_BODY_KIB * BYTES_PER_KIB;

/**
 * Read a request body as raw bytes (needed for signature checks).
 * @param req - the request.
 * @param maxBytes - limit; exceeding it throws {@link BodyTooLargeError} (→ 413).
 * @returns the body bytes.
 */
export async function readRawBody(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = chunk as Buffer;
    size += buf.length;
    if (size > maxBytes) throw new BodyTooLargeError();
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

/** Request path without the query string. */
export function pathOf(req: IncomingMessage): string {
  return (req.url ?? '').split('?')[0] ?? '';
}
