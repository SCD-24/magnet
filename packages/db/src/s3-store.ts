import { Readable } from 'node:stream';
import type { SharedObjectStore } from './shared-files-core.js';
import { encodeSegment, sha256Hex, signRequest } from './s3-sign.js';
import type { S3SignConfig } from './s3-sign.js';

export interface S3StoreConfig extends S3SignConfig {
  bucket: string;
  fetchImpl?: typeof fetch | undefined;
  requestTimeoutMs?: number | undefined;
}

export interface SharedFilesStore extends SharedObjectStore {
  get(key: string): Promise<Readable>;
}

export class ObjectStoreError extends Error {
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
