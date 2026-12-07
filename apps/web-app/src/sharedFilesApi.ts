import {
  BatchDeleteSharedFilesResponse,
  ListSharedFilesResponse,
  SharedFile,
  type BatchDeleteSharedFilesRequest,
  type ListSharedFilesQuery,
  type SharedFile as SharedFileRow,
} from '@magnet/api-contract';
import { ApiError, errorOf, toError, withQuery, type ApiConfig } from './api';

const HTTP_UNAUTHORIZED = 401;
const HTTP_OK_MIN = 200;
const HTTP_OK_MAX = 299;
/** Most files one list page returns; the client pages through the rest. */
const PAGE_SIZE = 500;
/** A strong ETag carrying a file version, e.g. `"7"`. */
const VERSION_ETAG = /^"(\d+)"$/;

/** Options of an upload. */
export interface UploadOptions {
  /**
   * Version of the file being replaced (sent as `If-Match`). Without it the upload is create-only
   * (`If-None-Match: *`) and an existing file answers 412 `version_mismatch`.
   */
  replaceVersion?: number;
  /** Called as bytes go out; `total` is the file size. */
  onProgress?: (loaded: number, total: number) => void;
  /** Aborts the upload; the promise then rejects with an ApiError of status 0. */
  signal?: AbortSignal;
}

/** A downloaded file. */
export interface DownloadedFile {
  blob: Blob;
  /** Last path segment, for the save dialog. */
  name: string;
  /** Version of these bytes, from the response's `ETag`; absent when the server sent none. */
  version?: number;
}

/** Calls of the shared-files API (`/v1/shared-files`). Failures reject with an ApiError. */
export interface SharedFilesApi {
  /** One page of files whose path starts with `prefix`. */
  listSharedFiles(query?: ListSharedFilesQuery): Promise<ListSharedFilesResponse>;
  /** Every file under `prefix`, following `nextPageToken` to the last page. */
  listAllSharedFiles(prefix?: string): Promise<SharedFileRow[]>;
  /** Writes the bytes at `path`; rejects with reason `version_mismatch` (412) on a version clash. */
  uploadSharedFile(path: string, file: Blob, options?: UploadOptions): Promise<SharedFileRow>;
  /** Stores a chat attachment of `threadId` at a path the server picks; it never overwrites. */
  uploadChatAttachment(
    threadId: string,
    file: File,
    options?: Pick<UploadOptions, 'onProgress' | 'signal'>,
  ): Promise<SharedFileRow>;
  /** Fetches the bytes of `path` and, when the server names it, their version. */
  downloadSharedFile(path: string): Promise<DownloadedFile>;
  /** Deletes `path`, optionally only at the given version. */
  deleteSharedFile(path: string, expectedVersion?: number): Promise<void>;
  /**
   * Moves `from` to `to`, optionally only if `from` is at `expectedVersion`. Rejects with 412
   * `version_mismatch`, 409 `exists` or 400 `invalid_path`.
   */
  moveSharedFile(from: string, to: string, expectedVersion?: number): Promise<SharedFileRow>;
  /**
   * Deletes up to 500 files in one request; an item's `version`, when given, must still be current.
   * Resolves with one result per item, in order (`deleted`, `not_found`, `stale` or `error`). Rejects
   * only when the request itself is refused (400 `invalid_request`, 413 `too_large`).
   */
  batchDeleteSharedFiles(
    items: BatchDeleteSharedFilesRequest['items'],
  ): Promise<BatchDeleteSharedFilesResponse>;
}

/**
 * URL of one file: each path segment is percent-encoded, the separators are kept.
 * @param base - API base URL.
 * @param path - relative file path.
 * @returns the absolute URL.
 */
export function sharedFileUrl(base: string, path: string): string {
  return `${base}/v1/shared-files/${path.split('/').map(encodeURIComponent).join('/')}`;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

/** Turns an XHR failure into an ApiError with the same mapping as every fetch call. */
function errorFrom(status: number, text: string): ApiError {
  return errorOf(status, parseJson(text));
}

function token(config: ApiConfig): string {
  const value = config.getToken();
  if (!value) throw new ApiError(HTTP_UNAUTHORIZED, 'unauthorized');
  return value;
}

async function call(config: ApiConfig, url: string, init: RequestInit = {}): Promise<Response> {
  const headers = { ...(init.headers as Record<string, string>), Authorization: bearer(config) };
  const res = await fetch(url, { ...init, headers });
  if (!res.ok) throw await toError(res);
  return res;
}

function bearer(config: ApiConfig): string {
  return `Bearer ${token(config)}`;
}

function uploadHeaders(file: Blob, replaceVersion: number | undefined): Record<string, string> {
  const headers: Record<string, string> =
    replaceVersion === undefined
      ? { 'If-None-Match': '*' }
      : { 'If-Match': `"${String(replaceVersion)}"` };
  if (file.type) headers['Content-Type'] = file.type;
  return headers;
}

/** PUT or POST with upload progress, which fetch cannot report. */
function sendWithProgress(
  url: string,
  headers: Record<string, string>,
  file: Blob,
  options: UploadOptions & { method?: 'POST' },
): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open(options.method ?? 'PUT', url);
    for (const [name, value] of Object.entries(headers)) xhr.setRequestHeader(name, value);
    xhr.upload.onprogress = (event) => options.onProgress?.(event.loaded, file.size);
    xhr.onerror = () => reject(new ApiError(0, 'unknown'));
    xhr.onabort = () => reject(new ApiError(0, 'unknown', 'aborted'));
    xhr.onload = () => {
      if (xhr.status < HTTP_OK_MIN || xhr.status > HTTP_OK_MAX) {
        reject(errorFrom(xhr.status, xhr.responseText));
        return;
      }
      options.onProgress?.(file.size, file.size);
      resolve(parseJson(xhr.responseText));
    };
    options.signal?.addEventListener('abort', () => xhr.abort());
    xhr.send(file);
  });
}

function fileName(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1);
}

/** The `If-Match` header guarding a delete against a concurrent replace. */
function ifMatch(expectedVersion?: number): Record<string, string> {
  return expectedVersion === undefined ? {} : { 'If-Match': `"${String(expectedVersion)}"` };
}

/** Follows `nextPageToken` from the first page to the last. */
async function listEverything(
  list: SharedFilesApi['listSharedFiles'],
  prefix?: string,
): Promise<SharedFileRow[]> {
  const files: SharedFileRow[] = [];
  let pageToken: string | undefined;
  do {
    const page = await list({ prefix, pageToken, limit: PAGE_SIZE });
    files.push(...page.files);
    pageToken = page.nextPageToken ?? undefined;
  } while (pageToken);
  return files;
}

async function upload(
  config: ApiConfig,
  path: string,
  file: Blob,
  options: UploadOptions,
): Promise<SharedFileRow> {
  const headers = {
    ...uploadHeaders(file, options.replaceVersion),
    Authorization: bearer(config),
  };
  const url = sharedFileUrl(config.apiUrl, path);
  return SharedFile.parse(await sendWithProgress(url, headers, file, options));
}

async function uploadAttachment(
  config: ApiConfig,
  threadId: string,
  file: File,
  options: UploadOptions,
): Promise<SharedFileRow> {
  const headers = {
    Authorization: bearer(config),
    'Content-Type': file.type || 'application/octet-stream',
  };
  const query = { thread: threadId, name: file.name };
  const url = withQuery(`${config.apiUrl}/v1/shared-files:upload`, query);
  return SharedFile.parse(
    await sendWithProgress(url, headers, file, { ...options, method: 'POST' }),
  );
}

/** The version a download's `ETag` names, or undefined when it names none. */
function versionOf(etag: string | null): number | undefined {
  const match = VERSION_ETAG.exec(etag ?? '');
  return match ? Number(match[1]) : undefined;
}

async function download(config: ApiConfig, path: string): Promise<DownloadedFile> {
  const res = await call(config, sharedFileUrl(config.apiUrl, path));
  const version = versionOf(res.headers.get('etag'));
  const file = { blob: await res.blob(), name: fileName(path) };
  return version === undefined ? file : { ...file, version };
}

async function move(
  config: ApiConfig,
  from: string,
  to: string,
  expectedVersion?: number,
): Promise<SharedFileRow> {
  const body = JSON.stringify({
    from,
    to,
    ...(expectedVersion === undefined ? {} : { expected_version: expectedVersion }),
  });
  const res = await call(config, `${config.apiUrl}/v1/shared-files:move`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body,
  });
  return SharedFile.parse(await res.json());
}

async function batchDelete(
  config: ApiConfig,
  items: BatchDeleteSharedFilesRequest['items'],
): Promise<BatchDeleteSharedFilesResponse> {
  const res = await call(config, `${config.apiUrl}/v1/shared-files:batchDelete`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ items }),
  });
  return BatchDeleteSharedFilesResponse.parse(await res.json());
}

/**
 * Creates the shared-files client. Every call sends the current bearer token.
 * @param config - base URLs and token getter.
 * @returns the shared-files client.
 */
export function sharedFilesApi(config: ApiConfig): SharedFilesApi {
  const listSharedFiles: SharedFilesApi['listSharedFiles'] = async (query = {}) => {
    const res = await call(config, withQuery(`${config.apiUrl}/v1/shared-files`, query));
    return ListSharedFilesResponse.parse(await res.json());
  };
  return {
    listSharedFiles,
    listAllSharedFiles: (prefix) => listEverything(listSharedFiles, prefix),
    uploadSharedFile: (path, file, options = {}) => upload(config, path, file, options),
    uploadChatAttachment: (threadId, file, options = {}) =>
      uploadAttachment(config, threadId, file, options),
    downloadSharedFile: (path) => download(config, path),
    deleteSharedFile: async (path, expectedVersion) => {
      const url = sharedFileUrl(config.apiUrl, path);
      await call(config, url, { method: 'DELETE', headers: ifMatch(expectedVersion) });
    },
    moveSharedFile: (from, to, expectedVersion) => move(config, from, to, expectedVersion),
    batchDeleteSharedFiles: (items) => batchDelete(config, items),
  };
}
