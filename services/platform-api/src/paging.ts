/** A 26-character Crockford-base32 ULID. */
export const ULID = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;

const HTTP_BAD_REQUEST = 400;
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;

/** A refused paging request: the HTTP status and error body to send. */
export interface PagingError {
  status: number;
  body: { code: string; message: string };
}

/**
 * Validate the shared `after` / `limit` paging query parameters of the ULID-cursor list routes.
 * @param q - request query string.
 * @returns the cursor (null on the first page) and clamped page size (1..200, default 50), or a
 *   400 error for a malformed `after` or `limit`.
 */
export function parsePaging(
  q: URLSearchParams,
): PagingError | { after: string | null; limit: number } {
  const after = q.get('after');
  const raw = q.get('limit');
  if (after !== null && !ULID.test(after)) {
    return { status: HTTP_BAD_REQUEST, body: { code: 'invalid_after', message: 'invalid after' } };
  }
  if (raw !== null && (!/^\d+$/.test(raw) || Number(raw) < 1)) {
    return { status: HTTP_BAD_REQUEST, body: { code: 'invalid_limit', message: 'invalid limit' } };
  }
  return { after, limit: raw === null ? DEFAULT_LIMIT : Math.min(Number(raw), MAX_LIMIT) };
}
