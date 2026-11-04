import {
  ListSharedFilesResponse,
  SharedFile,
  type ListSharedFilesQuery,
  type SharedFile as SharedFileRow,
} from '@magnet/api-contract';
import { ApiError, toError, withQuery, type ApiCode, type ApiConfig } from './api';

const HTTP_UNAUTHORIZED = 401;
const HTTP_NOT_FOUND = 404;
const HTTP_CONFLICT = 409;
const HTTP_TOO_LARGE = 413;
const HTTP_BAD_REQUEST = 400;
const HTTP_OK_MIN = 200;
const HTTP_OK_MAX = 299;
/** Most files one list page returns; the client pages through the rest. */
const PAGE_SIZE = 500;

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
  /** Fetches the bytes of `path`. */
  downloadSharedFile(path: string): Promise<DownloadedFile>;
  /** Deletes `path`, optionally only at the given version. */
  deleteSharedFile(path: string, expectedVersion?: number): Promise<void>;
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

function listUrl(base: string, query: ListSharedFilesQuery): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined) params.set(key, String(value));
  }
  const text = params.toString();
  return `${base}/v1/shared-files${text ? `?${text}` : ''}`;
}

function codeOf(status: number): ApiCode {
  if (status === HTTP_UNAUTHORIZED) return 'unauthorized';
  if (status === HTTP_NOT_FOUND) return 'not_found';
  if (status === HTTP_CONFLICT) return 'conflict';
  if (status === HTTP_TOO_LARGE) return 'too_large';
  if (status === HTTP_BAD_REQUEST) return 'validation';
  return 'unknown';
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

function errorFrom(status: number, text: string): ApiError {
  const body = parseJson(text);
  const code = (body as { code?: unknown } | null)?.code;
  return new ApiError(status, codeOf(status), typeof code === 'string' ? code : '', body);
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

async function download(config: ApiConfig, path: string): Promise<{ blob: Blob; name: string }> {
  const res = await call(config, sharedFileUrl(config.apiUrl, path));
  return { blob: await res.blob(), name: fileName(path) };
}

/**
 * Creates the shared-files client. Every call sends the current bearer token.
 * @param config - base URLs and token getter.
 * @returns the shared-files client.
 */
export function sharedFilesApi(config: ApiConfig): SharedFilesApi {
  const listSharedFiles: SharedFilesApi['listSharedFiles'] = async (query = {}) => {
    const res = await call(config, listUrl(config.apiUrl, query));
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
  };
}
