import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  BatchDeleteSharedFilesRequest,
  type BatchDeleteSharedFileResult,
} from '@magnet/api-contract';
import {
  MAX_SHARED_PATH_BYTES,
  SharedFileConflictError,
  SharedFileNotFoundError,
  SharedPathError,
  deleteSharedFile,
  normalizeSharedPath,
} from '@magnet/db';
import { createLogger, readJsonOr413, sendJson } from '@magnet/service-kit';
import { invalidRequest } from './shared-files-http.js';
import type { SharedFilesService } from './shared-files.js';

const HTTP_OK = 200;
/** Item cap of the request schema, repeated to size the body limit. */
const MAX_ITEMS = 500;
/** Most JSON bytes one path byte can take (`\u00XX` escaping). */
const JSON_ESCAPE_FACTOR = 6;
/** Room per item for the keys, version, punctuation and whitespace. */
const ITEM_OVERHEAD_BYTES = 128;
const BODY_MAX_BYTES =
  MAX_ITEMS * (MAX_SHARED_PATH_BYTES * JSON_ESCAPE_FACTOR + ITEM_OVERHEAD_BYTES);

const fallbackLogger = createLogger('platform-api', 'info');

type Item = BatchDeleteSharedFilesRequest['items'][number];

/** Turn a failed delete into its item result; an unexpected error is logged, never returned. */
function failed(
  svc: SharedFilesService,
  userId: string,
  path: string,
  err: unknown,
): BatchDeleteSharedFileResult {
  if (err instanceof SharedFileNotFoundError) return { path, status: 'not_found' };
  if (err instanceof SharedFileConflictError) return { path, status: 'stale' };
  if (err instanceof SharedPathError) return { path, status: 'error', error: 'invalid_path' };
  (svc.logger ?? fallbackLogger).error(
    { event: 'shared_files.batch_delete_failed', userId, path, err: String(err) },
    'batch delete item failed',
  );
  return { path, status: 'error', error: 'internal_error' };
}

/** Delete one item exactly as `DELETE /v1/shared-files/{path}` does (same db call and actor). */
async function deleteItem(
  svc: SharedFilesService,
  userId: string,
  { path, version }: Item,
): Promise<BatchDeleteSharedFileResult> {
  try {
    await deleteSharedFile(svc, {
      userId,
      path: normalizeSharedPath(path),
      actor: { kind: 'user' },
      ...(version === undefined ? {} : { expectedVersion: version }),
    });
    return { path, status: 'deleted' };
  } catch (err) {
    return failed(svc, userId, path, err);
  }
}

/**
 * Handle `POST /v1/shared-files:batchDelete`. Items are deleted one after another, each in its own
 * transaction, so audit events and object release match the single delete and one failure does not
 * stop the rest. Answers 400 / 413 for a bad body, else 200 with one result per item.
 * @param svc - pool and object store.
 * @param userId - authenticated user (the tenant).
 * @param req - request.
 * @param res - response.
 */
export async function batchDelete(
  svc: SharedFilesService,
  userId: string,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const raw = await readJsonOr413(req, res, BODY_MAX_BYTES);
  if (raw === null) return;
  const parsed = BatchDeleteSharedFilesRequest.safeParse(raw);
  if (!parsed.success) return invalidRequest(res, 'invalid batch delete body');
  const results: BatchDeleteSharedFileResult[] = [];
  for (const item of parsed.data.items) results.push(await deleteItem(svc, userId, item));
  sendJson(res, HTTP_OK, { results });
}
