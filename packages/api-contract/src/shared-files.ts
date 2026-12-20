import { z } from 'zod';
import { Zod3Datetime } from './errors.js';

const LIST_LIMIT_MAX = 500;
const PATH_MAX = 1024;

const BATCH_DELETE_MAX_ITEMS = 500;
const VERSION_MAX = 999_999_999;

export const SharedFileActor = z.object({
  kind: z.enum(['user', 'agent']),
  id: z.string().min(1),
});
export type SharedFileActor = z.infer<typeof SharedFileActor>;

export const SharedFile = z.object({
  path: z.string().min(1).max(PATH_MAX),
  size: z.number().int().min(0),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  version: z.number().int().min(1),
  updated_at: Zod3Datetime,
  last_actor: SharedFileActor,
});
export type SharedFile = z.infer<typeof SharedFile>;

export const ListSharedFilesQuery = z.object({
  prefix: z.string().min(1).max(PATH_MAX).optional(),
  pageToken: z.string().min(1).max(PATH_MAX).optional(),
  limit: z.coerce.number().int().min(1).max(LIST_LIMIT_MAX).optional(),
});
export type ListSharedFilesQuery = z.infer<typeof ListSharedFilesQuery>;

export const ListSharedFilesResponse = z.object({
  files: z.array(SharedFile),
  nextPageToken: z.string().nullable(),
});
export type ListSharedFilesResponse = z.infer<typeof ListSharedFilesResponse>;

export const MoveSharedFileRequest = z
  .object({
    from: z.string().min(1).max(PATH_MAX),
    to: z.string().min(1).max(PATH_MAX),
    expected_version: z.number().int().min(1).optional(),
  })
  .strict();
export type MoveSharedFileRequest = z.infer<typeof MoveSharedFileRequest>;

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
export type BatchDeleteSharedFilesRequest = z.infer<typeof BatchDeleteSharedFilesRequest>;

export const BatchDeleteSharedFileResult = z.object({
  path: z.string(),
  status: z.enum(['deleted', 'not_found', 'stale', 'error']),
  error: z.enum(['invalid_path', 'internal_error']).optional(),
});
export type BatchDeleteSharedFileResult = z.infer<typeof BatchDeleteSharedFileResult>;

export const BatchDeleteSharedFilesResponse = z.object({
  results: z.array(BatchDeleteSharedFileResult),
});
export type BatchDeleteSharedFilesResponse = z.infer<typeof BatchDeleteSharedFilesResponse>;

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
export type SharedFileErrorCode = z.infer<typeof SharedFileErrorCode>;

export const SharedFileErrorBody = z.object({
  code: SharedFileErrorCode,
  message: z.string(),
});
export type SharedFileErrorBody = z.infer<typeof SharedFileErrorBody>;
