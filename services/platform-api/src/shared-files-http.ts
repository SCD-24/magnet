import type { IncomingMessage, ServerResponse } from 'node:http';
import type { SharedFile as SharedFileJson, SharedFileErrorCode } from '@magnet/api-contract';
import {
  MAX_SHARED_FILE_BYTES,
  ObjectStoreError,
  SharedFileConflictError,
  SharedFileNotFoundError,
  SharedFileQuotaExceededError,
  SharedFileTooLargeError,
  SharedPathError,
  normalizeSharedPath,
  type SharedFile,
} from '@magnet/db';
import { sendError } from '@magnet/service-kit';

const HTTP_BAD_REQUEST = 400;
const HTTP_NOT_FOUND = 404;
const HTTP_CONFLICT = 409;
const HTTP_PRECONDITION_FAILED = 412;
const HTTP_TOO_LARGE = 413;
const HTTP_INSUFFICIENT_STORAGE = 507;
const HTTP_UNAVAILABLE = 503;
const CONTENT_TYPE_MAX = 255;
const IF_MATCH_DIGITS_MAX = 9;
const HEX_RADIX = 16;

/** Root of the shared-files API (list). */
export const SHARED_ROOT = '/v1/shared-files';
/** Path of the move action. */
export const SHARED_MOVE_PATH = '/v1/shared-files:move';
/** Path of the batch delete action. */
export const SHARED_BATCH_DELETE_PATH = '/v1/shared-files:batchDelete';
/** Path of the chat-attachment upload action. */
export const SHARED_UPLOAD_PATH = '/v1/shared-files:upload';
/** Prefix of per-file routes; the (percent-encoded) file path follows. */
export const SHARED_FILE_PREFIX = '/v1/shared-files/';

const OPAQUE = 'application/octet-stream';
const POST_ACTIONS: readonly string[] = [
  SHARED_MOVE_PATH,
  SHARED_UPLOAD_PATH,
  SHARED_BATCH_DELETE_PATH,
];

/**
 * Whether `method path` belongs to the shared-files API. `path` must be the RAW request path:
 * the WHATWG URL parser collapses `%2e%2e` segments, which would hide traversal attempts.
 * @param method - HTTP method.
 * @param path - raw (still percent-encoded) path without the query string.
 */
export function isSharedFilesRoute(method: string | undefined, path: string): boolean {
  if (path === SHARED_ROOT) return method === 'GET';
  if (POST_ACTIONS.includes(path)) return method === 'POST';
  if (!path.startsWith(SHARED_FILE_PREFIX) || path.length === SHARED_FILE_PREFIX.length) {
    return false;
  }
  return method === 'GET' || method === 'PUT' || method === 'DELETE';
}

/**
 * Raw request path (no query string, no decoding).
 * @param url - `req.url`.
 */
export function rawPath(url: string | undefined): string {
  const u = url ?? '/';
  const q = u.indexOf('?');
  return q < 0 ? u : u.slice(0, q);
}

/**
 * Send a shared-files error body.
 * @param res - response.
 * @param status - HTTP status.
 * @param code - contract error code.
 * @param msg - human-readable message.
 */
export const fail = (
  res: ServerResponse,
  status: number,
  code: SharedFileErrorCode,
  msg: string,
): void => sendError(res, status, code, msg);

/**
 * Answer 400 invalid_request.
 * @param res - response.
 * @param msg - what was malformed.
 */
export const invalidRequest = (res: ServerResponse, msg: string): void =>
  fail(res, HTTP_BAD_REQUEST, 'invalid_request', msg);

/**
 * Answer 404 not_found (also for another user's file).
 * @param res - response.
 */
export const notFound = (res: ServerResponse): void =>
  fail(res, HTTP_NOT_FOUND, 'not_found', 'shared file not found');

/**
 * Convert a database row to the public JSON shape.
 * @param f - stored file.
 */
export function toSharedFileJson(f: SharedFile): SharedFileJson {
  const agent = f.updatedBy.startsWith('agent:');
  return {
    path: f.path,
    size: f.sizeBytes,
    sha256: f.sha256,
    version: f.version,
    updated_at: f.updatedAt.toISOString(),
    last_actor: agent
      ? { kind: 'agent', id: f.updatedBy.slice('agent:'.length) }
      : { kind: 'user', id: f.userId },
  };
}

/**
 * Parse an `If-Match` header (`"3"`, `W/"3"` or `3`).
 * @param req - request.
 * @returns the version, undefined when the header is absent, null when malformed.
 */
export function parseIfMatch(req: IncomingMessage): number | null | undefined {
  const raw = req.headers['if-match'];
  if (raw === undefined) return undefined;
  const m = new RegExp(`^\\s*(?:W/)?"?(\\d{1,${IF_MATCH_DIGITS_MAX}})"?\\s*$`).exec(raw);
  const n = m?.[1] === undefined ? 0 : Number(m[1]);
  return n >= 1 ? n : null;
}

/**
 * Validate a path; sends 400 invalid_path on failure.
 * @param res - response.
 * @param path - decoded path.
 * @returns the normalised path, or undefined after answering.
 */
export function checkPath(res: ServerResponse, path: string): string | undefined {
  try {
    return normalizeSharedPath(path);
  } catch (err) {
    if (!(err instanceof SharedPathError)) throw err;
    fail(res, HTTP_BAD_REQUEST, 'invalid_path', err.message);
    return undefined;
  }
}

/**
 * Decode and validate the path of a `/v1/shared-files/{path}` request.
 * @param res - response (400 on failure).
 * @param encoded - percent-encoded path after the route prefix.
 * @returns the normalised path, or undefined after answering.
 */
export function filePath(res: ServerResponse, encoded: string): string | undefined {
  try {
    return checkPath(res, decodeURIComponent(encoded));
  } catch (err) {
    if (!(err instanceof URIError)) throw err;
    fail(res, HTTP_BAD_REQUEST, 'invalid_path', 'path is not valid percent-encoding');
    return undefined;
  }
}

/**
 * Content type to store: the request's, or octet-stream when absent or oversized.
 * @param req - request.
 */
export function contentType(req: IncomingMessage): string {
  const raw = req.headers['content-type']?.trim();
  return raw && raw.length <= CONTENT_TYPE_MAX ? raw : OPAQUE;
}

/**
 * Map a database-layer error to its response; rethrows anything unexpected.
 * @param res - response.
 * @param err - thrown error.
 * @param target - destination (or unconditionally written) path: a conflict on it with no existing
 *   version means "already exists" rather than a stale version.
 */
export function sendDbError(res: ServerResponse, err: unknown, target?: string): void {
  if (err instanceof SharedPathError) {
    return fail(res, HTTP_BAD_REQUEST, 'invalid_path', err.message);
  }
  if (err instanceof SharedFileNotFoundError) return notFound(res);
  if (err instanceof SharedFileTooLargeError) {
    return fail(res, HTTP_TOO_LARGE, 'too_large', err.message);
  }
  if (err instanceof SharedFileQuotaExceededError) {
    return fail(res, HTTP_INSUFFICIENT_STORAGE, 'quota_exceeded', 'storage quota exceeded');
  }
  if (err instanceof ObjectStoreError) {
    // The row exists but its bytes are gone: the file cannot be served, whatever the listing says.
    if (err.status === HTTP_NOT_FOUND) return notFound(res);
    return fail(res, HTTP_UNAVAILABLE, 'shared_files_unavailable', 'object store unavailable');
  }
  if (err instanceof SharedFileConflictError) {
    const exists = err.actualVersion === null && target !== undefined && err.path === target;
    if (exists) return fail(res, HTTP_CONFLICT, 'exists', 'destination already exists');
    return fail(res, HTTP_PRECONDITION_FAILED, 'version_mismatch', err.message);
  }
  throw err;
}

/**
 * Header-safe `attachment` disposition with an ASCII fallback and the UTF-8 name.
 * @param path - file path; its last segment is the download name.
 */
export function contentDisposition(path: string): string {
  const name = path.slice(path.lastIndexOf('/') + 1);
  const ascii = name.replace(/[^\x20-\x7e]|["\\%;]/g, '_');
  const utf8 = encodeURIComponent(name).replace(
    /['()*]/g,
    (c) => `%${c.charCodeAt(0).toString(HEX_RADIX)}`,
  );
  return `attachment; filename="${ascii}"; filename*=UTF-8''${utf8}`;
}

/** Answer 413, then drop the connection so a rejected upload is not read to the end. */
function tooLarge(req: IncomingMessage, res: ServerResponse, limit: number): void {
  res.setHeader('connection', 'close');
  fail(res, HTTP_TOO_LARGE, 'too_large', `file exceeds ${limit} bytes`);
  res.once('finish', () => req.destroy());
}

/**
 * Read the request body, answering 413 as soon as Content-Length or the bytes received exceed
 * the limit (100 MiB unless `limit` is lower).
 * @param req - request.
 * @param res - response.
 * @param limit - most bytes accepted.
 * @returns the body, or undefined after answering 413.
 */
export function readBody(
  req: IncomingMessage,
  res: ServerResponse,
  limit: number = MAX_SHARED_FILE_BYTES,
): Promise<Buffer | undefined> {
  if (Number(req.headers['content-length'] ?? 0) > limit) {
    tooLarge(req, res, limit);
    return Promise.resolve(undefined);
  }
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      const before = size;
      size += chunk.length;
      if (size <= limit) return void chunks.push(chunk);
      if (before > limit) return;
      chunks.length = 0;
      tooLarge(req, res, limit);
      resolve(undefined);
    });
    req.on('end', () => resolve(size > limit ? undefined : Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

/**
 * Opaque page token for a path.
 * @param path - last path of a page.
 */
export const encodeToken = (path: string): string =>
  Buffer.from(path, 'utf8').toString('base64url');

/**
 * Decode a page token.
 * @param token - client-supplied token.
 * @returns the path, or null when the token was not produced by {@link encodeToken}.
 */
export function decodeToken(token: string): string | null {
  const path = Buffer.from(token, 'base64url').toString('utf8');
  return path !== '' && encodeToken(path) === token ? path : null;
}
