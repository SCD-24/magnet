import { ULID } from './paging.js';

/** Messages per history page when `messages` is absent. */
const DEFAULT_PAGE_MESSAGES = 30;

/** Most messages a client may ask for in one history page. */
const MAX_PAGE_MESSAGES = 100;

/** A latest (`before` null) or before history page request of thread events. */
export interface HistoryPaging {
  /** Exclusive event-id cursor, or null for the latest page. */
  before: string | null;
  /** Messages per page, 1..100. */
  messages: number;
}

/**
 * Parse the `latest=true` / `before=<ULID>` / `messages=<n>` history paging of
 * GET /v1/threads/:id/events. Neither may be combined with each other, `after` or `limit`.
 * @param q - request query string.
 * @returns the paging, null for an `after` / `limit` request (no `latest`, `before` or
 *   `messages`), or the 400 error code: `mixed_cursors`, `invalid_latest`, `invalid_before` or
 *   `invalid_messages`.
 */
export function parseHistoryPaging(q: URLSearchParams): HistoryPaging | null | string {
  const latest = q.get('latest');
  const before = q.get('before');
  const messages = q.get('messages');
  if (latest === null && before === null) return messages === null ? null : 'mixed_cursors';
  if (q.has('after') || q.has('limit') || (latest !== null && before !== null)) {
    return 'mixed_cursors';
  }
  if (latest !== null && latest !== 'true') return 'invalid_latest';
  if (before !== null && !ULID.test(before)) return 'invalid_before';
  if (messages === null) return { before, messages: DEFAULT_PAGE_MESSAGES };
  const n = Number(messages);
  if (!/^\d+$/.test(messages) || n < 1 || n > MAX_PAGE_MESSAGES) return 'invalid_messages';
  return { before, messages: n };
}
