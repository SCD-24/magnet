/**
 * `GET /v1/admin/feedback`: every user's feedback reports, newest first. The caller has already
 * passed the admin check in `handleAdmin`; the rows are read across tenants only through
 * `runtime.list_feedback_reports`. The text is never logged.
 */
import type { ServerResponse } from 'node:http';
import type { FeedbackReport } from '@magnet/api-contract';
import { withUserContext } from '@magnet/db';
import { sendError, sendJson } from '@magnet/service-kit';
import type pg from 'pg';
import { ULID, parseLimit } from './paging.js';

/** Path of the feedback report list. */
export const ADMIN_FEEDBACK_PATH = '/v1/admin/feedback';

const HTTP_OK = 200;
const HTTP_BAD_REQUEST = 400;
const LIST_SQL = `SELECT id, user_id, kind, text, thread_id, agent_id, client, created_at
  FROM runtime.list_feedback_reports($1, $2)`;

type Row = Omit<FeedbackReport, 'created_at'> & { created_at: Date };

const toReport = (r: Row): FeedbackReport => ({ ...r, created_at: r.created_at.toISOString() });

/**
 * Answer a page of reports `{reports, nextBefore}`: `limit` 1..200 (default 50, larger values are
 * clamped), `before` the previous page's `nextBefore`.
 * @param pool - database pool.
 * @param adminUserId - the authenticated administrator.
 * @param q - query string.
 * @param res - response.
 */
export async function listFeedback(
  pool: pg.Pool,
  adminUserId: string,
  q: URLSearchParams,
  res: ServerResponse,
): Promise<void> {
  const limit = parseLimit(q.get('limit'));
  if (limit === undefined) {
    return sendError(res, HTTP_BAD_REQUEST, 'invalid_limit', 'invalid limit');
  }
  const before = q.get('before');
  if (before !== null && !ULID.test(before)) {
    return sendError(res, HTTP_BAD_REQUEST, 'invalid_before', 'invalid before');
  }
  const { rows } = await withUserContext(pool, adminUserId, (c) =>
    c.query<Row>(LIST_SQL, [limit, before]),
  );
  const nextBefore = rows.length === limit ? (rows[rows.length - 1]?.id ?? null) : null;
  sendJson(res, HTTP_OK, { reports: rows.map(toReport), nextBefore });
}
