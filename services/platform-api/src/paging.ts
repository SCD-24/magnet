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
 * Parse the `limit` query value of a list route.
 * @param raw - the raw `limit` value, or null when absent.
 * @returns the page size (default 50, clamped to 200), or undefined when `raw` is not a positive
 *   integer.
 */
export function parseLimit(raw: string | null): number | undefined {
  if (raw === null) return DEFAULT_LIMIT;
  if (!/^\d+$/.test(raw) || Number(raw) < 1) return undefined;
  return Math.min(Number(raw), MAX_LIMIT);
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
  const limit = parseLimit(q.get('limit'));
  if (after !== null && !ULID.test(after)) {
    return { status: HTTP_BAD_REQUEST, body: { code: 'invalid_after', message: 'invalid after' } };
  }
  if (limit === undefined) {
    return { status: HTTP_BAD_REQUEST, body: { code: 'invalid_limit', message: 'invalid limit' } };
  }
  return { after, limit };
}
