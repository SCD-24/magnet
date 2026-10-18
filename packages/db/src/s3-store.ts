import { Readable } from 'node:stream';
import type { SharedObjectStore } from './shared-files-core.js';
import { encodeSegment, sha256Hex, signRequest } from './s3-sign.js';
import type { S3SignConfig } from './s3-sign.js';

/** Settings of the S3-compatible (MinIO) endpoint that holds shared file bytes. */
export interface S3StoreConfig extends S3SignConfig {
  bucket: string;
  /** Injectable for tests. */
  fetchImpl?: typeof fetch | undefined;
  /**
   * Time an object-store request may wait for the endpoint's answer before it fails (ms); an
   * upload gets extra time proportional to its size. Defaults to 30 s. A paused or unreachable
   * endpoint therefore fails the request instead of hanging it forever.
   */
  requestTimeoutMs?: number | undefined;
}

/** Object store used by the shared-files routes: the db layer's put/delete plus streaming reads. */
export interface SharedFilesStore extends SharedObjectStore {
  /** Stream the object under `key`; rejects when it does not exist. */
  get(key: string): Promise<Readable>;
}

/** The object store failed or could not be reached. */
export class ObjectStoreError extends Error {
  /** HTTP status of the store's answer; undefined when it never answered (timeout, refused). */
  readonly status: number | undefined;

  constructor(message: string, status?: number, options?: ErrorOptions) {
    super(message, options);
    this.name = 'ObjectStoreError';
    this.status = status;
  }
}

const HTTP_NOT_FOUND = 404;
const ERROR_DETAIL_CHARS = 200;
const EMPTY_SHA256 = sha256Hex('');
const DEFAULT_TIMEOUT_MS = 30_000;
/** Slowest upload rate (bytes/s) the extra per-size timeout allowance assumes. */
const BYTES_PER_KIB = 1024;
const MIN_UPLOAD_KIB_PER_SECOND = 256;
const MIN_UPLOAD_BYTES_PER_SECOND = MIN_UPLOAD_KIB_PER_SECOND * BYTES_PER_KIB;
const MS_PER_SECOND = 1000;

function requester(cfg: S3StoreConfig) {
  const doFetch = cfg.fetchImpl ?? fetch;
  const base = cfg.endpoint.replace(/\/+$/, '');
  const baseTimeout = cfg.requestTimeoutMs ?? DEFAULT_TIMEOUT_MS;
  return async (method: string, key: string, body?: Uint8Array, contentType?: string) => {
    const path = `/${encodeSegment(cfg.bucket)}/${key.split('/').map(encodeSegment).join('/')}`;
    const hash = body === undefined ? EMPTY_SHA256 : sha256Hex(body);
    const headers = signRequest(cfg, method, path, hash, new Date());
    if (contentType !== undefined) headers['content-type'] = contentType;
    const sizeAllowance = ((body?.byteLength ?? 0) / MIN_UPLOAD_BYTES_PER_SECOND) * MS_PER_SECOND;
    // Bounds the wait for the answer only: a download that has started streams without a limit.
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), baseTimeout + sizeAllowance);
    const init: RequestInit = { method, headers, signal: abort.signal };
    if (body !== undefined) init.body = Buffer.from(body);
    try {
      return await doFetch(`${base}${path}`, init);
    } catch (error) {
      throw new ObjectStoreError(`object store ${method} did not complete`, undefined, {
        cause: error,
      });
    } finally {
      clearTimeout(timer);
    }
  };
}

async function check(res: Response, what: string): Promise<void> {
  if (res.ok) return;
  const detail = (await res.text().catch(() => '')).slice(0, ERROR_DETAIL_CHARS);
  throw new ObjectStoreError(`object store ${what} failed: ${res.status} ${detail}`, res.status);
}

/**
 * Object store over the S3 REST API (SigV4, path-style), enough for MinIO: PUT, GET, DELETE.
 * @param cfg - endpoint, bucket and credentials.
 */
export function createS3Store(cfg: S3StoreConfig): SharedFilesStore {
  const request = requester(cfg);
  return {
    async put(key, body, contentType) {
      await check(await request('PUT', key, body, contentType), 'put');
    },
    async delete(key) {
      const res = await request('DELETE', key);
      if (res.status === HTTP_NOT_FOUND) await res.body?.cancel();
      else await check(res, 'delete');
    },
    async get(key) {
      const res = await request('GET', key);
      await check(res, 'get');
      if (res.body === null) throw new ObjectStoreError('object store get returned no body');
      return Readable.fromWeb(res.body as Parameters<typeof Readable.fromWeb>[0]);
    },
  };
}
