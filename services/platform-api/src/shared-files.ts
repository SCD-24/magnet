import type { IncomingMessage, ServerResponse } from 'node:http';
import { pipeline } from 'node:stream/promises';
import { ListSharedFilesQuery, MoveSharedFileRequest } from '@magnet/api-contract';
import {
  MAX_SHARED_LIST_LIMIT,
  deleteSharedFile,
  getSharedFile,
  listSharedFiles,
  moveSharedFile,
  putSharedFileDetailed,
  sharedFilesUsage,
  type PutSharedFileResult,
  type SharedFile,
  type SharedFilesStore,
} from '@magnet/db';
import { readJsonOr413, sendJson } from '@magnet/service-kit';
import type { Logger } from '@magnet/service-kit';
import type pg from 'pg';
import { batchDelete } from './shared-files-batch.js';
import {
  SHARED_BATCH_DELETE_PATH,
  SHARED_FILE_PREFIX,
  SHARED_MOVE_PATH,
  SHARED_ROOT,
  SHARED_UPLOAD_PATH,
  checkPath,
  contentDisposition,
  contentType,
  decodeToken,
  encodeToken,
  fail,
  filePath,
  invalidRequest,
  notFound,
  parseIfMatch,
  readBody,
  sendDbError,
  toSharedFileJson,
} from './shared-files-http.js';

import {
  UPLOAD_MAX_BYTES,
  UploadGuard,
  isThreadId,
  isUploadsPath,
  uploadPath,
} from './shared-uploads.js';

export { isSharedFilesRoute, rawPath } from './shared-files-http.js';

/** Dependencies of the shared-files routes. */
export interface SharedFilesService {
  /** Pool whose connections run as the `platform_api_files` role (audit trust/source). */
  pool: pg.Pool;
  store: SharedFilesStore;
  /** Most bytes one user may store in total; exceeding it answers 507. */
  quotaBytes: number;
  /** Told about objects that could not be removed (see `SharedFilesDeps.onOrphan`). */
  onOrphan?: ((key: string, error: unknown) => void) | undefined;
  /** Upload limiter (per process); created on first upload when absent. */
  uploadGuard?: UploadGuard | undefined;
  /** Receives unexpected batch delete failures; a platform-api logger is used when absent. */
  logger?: Pick<Logger, 'error'> | undefined;
}

const HTTP_BAD_REQUEST = 400;
const HTTP_OK = 200;
const HTTP_CREATED = 201;
const HTTP_NO_CONTENT = 204;
const HTTP_TOO_MANY_REQUESTS = 429;
const HTTP_UNAVAILABLE = 503;
const HTTP_INSUFFICIENT_STORAGE = 507;
const MOVE_BODY_MAX_BYTES = 8192;
const DEFAULT_LIST_LIMIT = 100;
const KIB = 1024;
const GIB = KIB * KIB * KIB;
const DEFAULT_QUOTA_GIB = 5;

/** Default quota (bytes) when SHARED_FILES_QUOTA_BYTES is unset: 5 GiB. */
export const DEFAULT_SHARED_QUOTA_BYTES = DEFAULT_QUOTA_GIB * GIB;

type Svc = SharedFilesService;
const USER = { kind: 'user' } as const;

function toPage(rows: SharedFile[], limit: number) {
  const page = rows.slice(0, limit);
  const last = page[page.length - 1];
  // The db layer caps a page at MAX_SHARED_LIST_LIMIT, so a full max-size page may be the last
  // one; the next page is then simply empty.
  const more = rows.length > limit || rows.length === MAX_SHARED_LIST_LIMIT;
  return {
    files: page.map(toSharedFileJson),
    nextPageToken: more && last ? encodeToken(last.path) : null,
  };
}

async function list(
  svc: Svc,
  userId: string,
  query: URLSearchParams,
  res: ServerResponse,
): Promise<void> {
  const parsed = ListSharedFilesQuery.safeParse(Object.fromEntries(query));
  if (!parsed.success) return invalidRequest(res, 'invalid list query');
  const { prefix, pageToken, limit = DEFAULT_LIST_LIMIT } = parsed.data;
  const after = pageToken === undefined ? undefined : decodeToken(pageToken);
  if (after === null) return invalidRequest(res, 'invalid pageToken');
  const folder = prefix?.replace(/\/+$/, '');
  if (folder && checkPath(res, folder) === undefined) return;
  try {
    const rows = await listSharedFiles(svc.pool, userId, {
      limit: limit + 1,
      ...(folder ? { folder } : {}),
      ...(after === undefined ? {} : { after }),
    });
    sendJson(res, HTTP_OK, toPage(rows, limit));
  } catch (err) {
    sendDbError(res, err);
  }
}

async function overQuota(svc: Svc, userId: string, path: string, incoming: number) {
  const [used, existing] = await Promise.all([
    sharedFilesUsage(svc.pool, userId),
    getSharedFile(svc.pool, userId, path),
  ]);
  return used - (existing?.sizeBytes ?? 0) + incoming > svc.quotaBytes;
}

/** Version a write must match: `If-None-Match: *` means create-only (0), else `If-Match`. */
function writePrecondition(req: IncomingMessage): number | null | undefined {
  return req.headers['if-none-match'] === '*' ? 0 : parseIfMatch(req);
}

/**
 * Store the upload unless it breaks the quota (answered 507; undefined then). The check here only
 * spares an obviously doomed upload; the authoritative one runs inside the write transaction.
 */
async function store(
  svc: Svc,
  userId: string,
  path: string,
  body: Buffer,
  put: { req: IncomingMessage; expected: number | undefined },
  res: ServerResponse,
): Promise<PutSharedFileResult | undefined> {
  if (await overQuota(svc, userId, path, body.length)) {
    fail(res, HTTP_INSUFFICIENT_STORAGE, 'quota_exceeded', 'storage quota exceeded');
    return undefined;
  }
  const { req, expected } = put;
  return putSharedFileDetailed(svc, {
    ...{ userId, path, body, contentType: contentType(req), actor: USER },
    quotaBytes: svc.quotaBytes,
    ...(typeof expected === 'number' ? { expectedVersion: expected } : {}),
  });
}

async function upload(
  svc: Svc,
  userId: string,
  encoded: string,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const path = filePath(res, encoded);
  const expected = writePrecondition(req);
  if (path === undefined) return;
  if (isUploadsPath(path)) return reservedPath(res);
  if (expected === null) return invalidRequest(res, 'invalid If-Match');
  const body = await readBody(req, res);
  if (body === undefined) return;
  await saveBody(svc, { userId, path, body, req, expected }, res);
}

function reservedPath(res: ServerResponse): void {
  fail(res, HTTP_BAD_REQUEST, 'invalid_path', 'uploads/ is reserved; use /v1/shared-files:upload');
}

async function saveBody(
  svc: Svc,
  put: { userId: string; path: string; body: Buffer; req: IncomingMessage; expected?: number },
  res: ServerResponse,
): Promise<void> {
  const { userId, path, body, req, expected } = put;
  try {
    const result = await store(svc, userId, path, body, { req, expected }, res);
    if (result === undefined) return;
    const { file, created } = result;
    res.setHeader('etag', `"${file.version}"`);
    sendJson(res, created ? HTTP_CREATED : HTTP_OK, toSharedFileJson(file));
  } catch (err) {
    // A conflict on an unconditional write is a lost create race: "exists", not a stale version.
    sendDbError(res, err, expected === undefined ? path : undefined);
  }
}

/**
 * Store a chat attachment at a server-generated `uploads/<threadId>/<ulid>-<name>` path, create-only
 * (version 0), so no client-chosen name can collide with or replace an existing upload.
 */
async function uploadAttachment(
  svc: Svc,
  userId: string,
  req: IncomingMessage,
  query: URLSearchParams,
  res: ServerResponse,
): Promise<void> {
  const thread = query.get('thread') ?? '';
  const name = query.get('name') ?? '';
  if (!isThreadId(thread) || name === '') return invalidRequest(res, 'thread and name required');
  svc.uploadGuard ??= new UploadGuard();
  const slot = svc.uploadGuard.acquire(userId);
  if (typeof slot === 'string') {
    return fail(res, HTTP_TOO_MANY_REQUESTS, 'rate_limited', 'too many uploads');
  }
  try {
    const body = await readBody(req, res, UPLOAD_MAX_BYTES);
    if (body === undefined) return;
    const path = uploadPath(thread, name);
    await saveBody(svc, { userId, path, body, req, expected: 0 }, res);
  } finally {
    slot();
  }
}

/** Open the object's bytes before any header is sent; a failure answers a JSON error. */
async function openObject(svc: Svc, key: string, res: ServerResponse) {
  try {
    return await svc.store.get(key);
  } catch (err) {
    sendDbError(res, err);
    return undefined;
  }
}

async function download(
  svc: Svc,
  userId: string,
  encoded: string,
  res: ServerResponse,
): Promise<void> {
  const path = filePath(res, encoded);
  if (path === undefined) return;
  const file = await getSharedFile(svc.pool, userId, path);
  if (file === null) return notFound(res);
  const stream = await openObject(svc, file.objectKey, res);
  if (stream === undefined) return;
  res.writeHead(HTTP_OK, {
    'content-type': file.contentType,
    'content-length': file.sizeBytes,
    'content-disposition': contentDisposition(file.path),
    'x-content-type-options': 'nosniff',
    'content-security-policy': "sandbox; default-src 'none'",
    'cache-control': 'private, no-store',
    etag: `"${file.version}"`,
  });
  await pipeline(stream, res).catch(() => res.destroy());
}

async function remove(
  svc: Svc,
  userId: string,
  encoded: string,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const path = filePath(res, encoded);
  const expected = parseIfMatch(req);
  if (path === undefined) return;
  if (expected === null) return invalidRequest(res, 'invalid If-Match');
  try {
    await deleteSharedFile(svc, {
      userId,
      path,
      actor: { kind: 'user' },
      ...(expected === undefined ? {} : { expectedVersion: expected }),
    });
    res.writeHead(HTTP_NO_CONTENT).end();
  } catch (err) {
    sendDbError(res, err);
  }
}

/** The validated move body, or undefined after answering 400 / 413. */
async function parseMove(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<MoveSharedFileRequest | undefined> {
  const raw = await readJsonOr413(req, res, MOVE_BODY_MAX_BYTES);
  if (raw === null) return undefined;
  const parsed = MoveSharedFileRequest.safeParse(raw);
  if (parsed.success) return parsed.data;
  invalidRequest(res, 'invalid move body');
  return undefined;
}

async function move(
  svc: Svc,
  userId: string,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const body = await parseMove(req, res);
  if (body === undefined) return;
  const from = checkPath(res, body.from);
  const to = from === undefined ? undefined : checkPath(res, body.to);
  if (from === undefined || to === undefined) return;
  if (isUploadsPath(to)) return reservedPath(res);
  const { expected_version: expectedVersion } = body;
  try {
    const moved = await moveSharedFile(svc, {
      ...{ userId, from, to, actor: USER },
      ...(expectedVersion === undefined ? {} : { expectedVersion }),
    });
    res.setHeader('etag', `"${moved.version}"`);
    sendJson(res, HTTP_OK, toSharedFileJson(moved));
  } catch (err) {
    sendDbError(res, err, to);
  }
}

/**
 * Handle the shared-files routes for an authenticated caller; callers must have matched the route
 * with `isSharedFilesRoute`.
 * @param svc - pool, object store and quota; undefined when the object store is not configured.
 * @param userId - authenticated user (the tenant).
 * @param req - request.
 * @param path - raw request path (see `rawPath`).
 * @param query - parsed query string.
 * @param res - response.
 */
export async function handleSharedFiles(
  svc: Svc | undefined,
  userId: string,
  req: IncomingMessage,
  path: string,
  query: URLSearchParams,
  res: ServerResponse,
): Promise<void> {
  if (svc === undefined) {
    return fail(res, HTTP_UNAVAILABLE, 'shared_files_unavailable', 'shared files unavailable');
  }
  if (path === SHARED_ROOT) return list(svc, userId, query, res);
  if (path === SHARED_MOVE_PATH) return move(svc, userId, req, res);
  if (path === SHARED_BATCH_DELETE_PATH) return batchDelete(svc, userId, req, res);
  if (path === SHARED_UPLOAD_PATH) return uploadAttachment(svc, userId, req, query, res);
  const encoded = path.slice(SHARED_FILE_PREFIX.length);
  if (req.method === 'PUT') return upload(svc, userId, encoded, req, res);
  if (req.method === 'DELETE') return remove(svc, userId, encoded, req, res);
  return download(svc, userId, encoded, res);
}
