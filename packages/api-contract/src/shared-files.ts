import { z } from 'zod';
import { Zod3Datetime } from './errors.js';

/** Most files one list page returns (matches the database layer's cap). */
const LIST_LIMIT_MAX = 500;
/** Longest accepted path or prefix, in characters (a byte cap is enforced server-side). */
const PATH_MAX = 1024;

/** Most files one batch delete names. */
const BATCH_DELETE_MAX_ITEMS = 500;
/** Largest version a precondition accepts (nine digits, as `If-Match` does). */
const VERSION_MAX = 999_999_999;

/** Who last changed a file: the signed-in user, or an agent. */
export const SharedFileActor = z.object({
  kind: z.enum(['user', 'agent']),
  id: z.string().min(1),
});
/** Inferred type of {@link SharedFileActor}. */
export type SharedFileActor = z.infer<typeof SharedFileActor>;

/**
 * One file of the shared folder as the API returns it. `version` starts at 1 and counts changes; a
 * path created again after a delete continues after the deleted file's version.
 */
export const SharedFile = z.object({
  path: z.string().min(1).max(PATH_MAX),
  size: z.number().int().min(0),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  version: z.number().int().min(1),
  updated_at: Zod3Datetime,
  last_actor: SharedFileActor,
});
/** Inferred type of {@link SharedFile}. */
export type SharedFile = z.infer<typeof SharedFile>;

/** Query of GET /v1/shared-files; every field is optional. */
export const ListSharedFilesQuery = z.object({
  prefix: z.string().min(1).max(PATH_MAX).optional(),
  pageToken: z.string().min(1).max(PATH_MAX).optional(),
  limit: z.coerce.number().int().min(1).max(LIST_LIMIT_MAX).optional(),
});
/** Inferred type of {@link ListSharedFilesQuery}. */
export type ListSharedFilesQuery = z.infer<typeof ListSharedFilesQuery>;

/** 200 body of GET /v1/shared-files; `nextPageToken` is null on the last page. */
export const ListSharedFilesResponse = z.object({
  files: z.array(SharedFile),
  nextPageToken: z.string().nullable(),
});
/** Inferred type of {@link ListSharedFilesResponse}. */
export type ListSharedFilesResponse = z.infer<typeof ListSharedFilesResponse>;

/** Request body of POST /v1/shared-files:move. Strict. */
export const MoveSharedFileRequest = z
  .object({
    from: z.string().min(1).max(PATH_MAX),
    to: z.string().min(1).max(PATH_MAX),
    expected_version: z.number().int().min(1).optional(),
  })
  .strict();
/** Inferred type of {@link MoveSharedFileRequest}. */
export type MoveSharedFileRequest = z.infer<typeof MoveSharedFileRequest>;

/**
 * Request body of POST /v1/shared-files:batchDelete. Strict. Path rules are applied per item by the
 * server, so a bad path fails that item only. `version`, when given, must still be current.
 */
export const BatchDeleteSharedFilesRequest = z
  .object({
    items: z
      .array(
        z
          .object({
            path: z.string(),
            version: z.number().int().min(1).max(VERSION_MAX).optional(),
          })
          .strict(),
      )
      .min(1)
      .max(BATCH_DELETE_MAX_ITEMS),
  })
  .strict();
/** Inferred type of {@link BatchDeleteSharedFilesRequest}. */
export type BatchDeleteSharedFilesRequest = z.infer<typeof BatchDeleteSharedFilesRequest>;

/**
 * Outcome of one batch delete item, with `path` as it was sent. `error` is set only when `status`
 * is `error`.
 */
export const BatchDeleteSharedFileResult = z.object({
  path: z.string(),
  status: z.enum(['deleted', 'not_found', 'stale', 'error']),
  error: z.enum(['invalid_path', 'internal_error']).optional(),
});
/** Inferred type of {@link BatchDeleteSharedFileResult}. */
export type BatchDeleteSharedFileResult = z.infer<typeof BatchDeleteSharedFileResult>;

/** 200 body of POST /v1/shared-files:batchDelete; `results` follows the order of `items`. */
export const BatchDeleteSharedFilesResponse = z.object({
  results: z.array(BatchDeleteSharedFileResult),
});
/** Inferred type of {@link BatchDeleteSharedFilesResponse}. */
export type BatchDeleteSharedFilesResponse = z.infer<typeof BatchDeleteSharedFilesResponse>;

/**
 * Error codes of the shared-files routes, with their HTTP status: `invalid_path` 400,
 * `invalid_request` 400 (malformed query, body, page token or If-Match), `version_mismatch` 412,
 * `exists` 409, `too_large` 413, `quota_exceeded` 507, `rate_limited` 429 (upload route only). A missing file (or one owned by another
 * user) is `not_found` 404; an unconfigured object store is `shared_files_unavailable` 503.
 */
export const SharedFileErrorCode = z.enum([
  'invalid_path',
  'invalid_request',
  'version_mismatch',
  'exists',
  'too_large',
  'quota_exceeded',
  'rate_limited',
  'not_found',
  'shared_files_unavailable',
]);
/** Inferred type of {@link SharedFileErrorCode}. */
export type SharedFileErrorCode = z.infer<typeof SharedFileErrorCode>;

/** Error body of the shared-files routes. */
export const SharedFileErrorBody = z.object({
  code: SharedFileErrorCode,
  message: z.string(),
});
/** Inferred type of {@link SharedFileErrorBody}. */
export type SharedFileErrorBody = z.infer<typeof SharedFileErrorBody>;
