import { ULID } from './paging.js';

const DEFAULT_PAGE_MESSAGES = 30;

const MAX_PAGE_MESSAGES = 100;

export interface HistoryPaging {
  before: string | null;
  messages: number;
}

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
