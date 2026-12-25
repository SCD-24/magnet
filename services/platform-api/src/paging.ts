import { HTTP_BAD_REQUEST } from '@magnet/service-kit';
export const ULID = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;

export interface PagingError {
  status: number;
  body: { code: string; message: string };
}

export function parseLimit(raw: string | null): number | undefined {
  if (raw === null) return DEFAULT_LIMIT;
  if (!/^\d+$/.test(raw) || Number(raw) < 1) return undefined;
  return Math.min(Number(raw), MAX_LIMIT);
}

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
