import { Readable } from 'node:stream';
import type { SharedObjectStore } from '@magnet/db';
import { encodeSegment, sha256Hex, signRequest } from './s3-sign.js';
import type { S3SignConfig } from './s3-sign.js';

/** Settings of the S3-compatible (MinIO) endpoint that holds shared file bytes. */
export interface S3StoreConfig extends S3SignConfig {
  bucket: string;
  /** Injectable for tests. */
  fetchImpl?: typeof fetch | undefined;
}

/** Object store used by the shared-files routes: the db layer's put/delete plus streaming reads. */
export interface SharedFilesStore extends SharedObjectStore {
  /** Stream the object under `key`; rejects when it does not exist. */
  get(key: string): Promise<Readable>;
}

const HTTP_NOT_FOUND = 404;
const ERROR_DETAIL_CHARS = 200;
const EMPTY_SHA256 = sha256Hex('');

function requester(cfg: S3StoreConfig) {
  const doFetch = cfg.fetchImpl ?? fetch;
  const base = cfg.endpoint.replace(/\/+$/, '');
  return (method: string, key: string, body?: Uint8Array, contentType?: string) => {
    const path = `/${encodeSegment(cfg.bucket)}/${key.split('/').map(encodeSegment).join('/')}`;
    const hash = body === undefined ? EMPTY_SHA256 : sha256Hex(body);
    const headers = signRequest(cfg, method, path, hash, new Date());
    if (contentType !== undefined) headers['content-type'] = contentType;
    const init: RequestInit = { method, headers };
    if (body !== undefined) init.body = Buffer.from(body);
    return doFetch(`${base}${path}`, init);
  };
}

async function check(res: Response, what: string): Promise<void> {
  if (res.ok) return;
  const detail = (await res.text().catch(() => '')).slice(0, ERROR_DETAIL_CHARS);
  throw new Error(`object store ${what} failed: ${res.status} ${detail}`);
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
      if (res.body === null) throw new Error('object store get returned no body');
      return Readable.fromWeb(res.body as Parameters<typeof Readable.fromWeb>[0]);
    },
  };
}
