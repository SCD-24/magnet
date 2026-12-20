import { createHash } from 'node:crypto';
import { ObjectStoreError, type SharedFilesStore } from '@magnet/db';

const REF_PATTERN = /^[0-9a-f]{64}$/;
const HTTP_NOT_FOUND = 404;
export const CHECKPOINT_OBJECT_PREFIX = 'step-checkpoints';
const RESULT_CONTENT_TYPE = 'text/plain; charset=utf-8';

export interface ResultStore {
  put(key: string, content: string): Promise<string>;
  get(ref: string): Promise<string | undefined>;
  remove(ref: string): Promise<void>;
  refOf(key: string): string | undefined;
}

export function memoryResultStore(): ResultStore & { size(): number } {
  const items = new Map<string, string>();
  return {
    put: (key, content) => {
      items.set(key, content);
      return Promise.resolve(key);
    },
    get: (ref) => Promise.resolve(items.get(ref)),
    remove: (ref) => {
      items.delete(ref);
      return Promise.resolve();
    },
    refOf: (key) => key,
    size: () => items.size,
  };
}

async function readText(store: SharedFilesStore, objectKey: string): Promise<string | undefined> {
  try {
    const chunks: Buffer[] = [];
    for await (const chunk of await store.get(objectKey)) chunks.push(Buffer.from(chunk as Buffer));
    return Buffer.concat(chunks).toString('utf8');
  } catch (error) {
    if (error instanceof ObjectStoreError && error.status === HTTP_NOT_FOUND) return undefined;
    throw error;
  }
}

export function sharedFilesResultStore(store: SharedFilesStore): ResultStore {
  const objectKey = (ref: string): string | undefined =>
    REF_PATTERN.test(ref) ? `${CHECKPOINT_OBJECT_PREFIX}/${ref}` : undefined;
  const refOf = (key: string): string => createHash('sha256').update(key).digest('hex');
  return {
    refOf,
    async put(key, content) {
      const ref = refOf(key);
      await store.put(
        `${CHECKPOINT_OBJECT_PREFIX}/${ref}`,
        Buffer.from(content, 'utf8'),
        RESULT_CONTENT_TYPE,
      );
      return ref;
    },
    async get(ref) {
      const path = objectKey(ref);
      return path === undefined ? undefined : readText(store, path);
    },
    async remove(ref) {
      const path = objectKey(ref);
      if (path !== undefined) await store.delete(path);
    },
  };
}

export function unavailableResultStore(): ResultStore {
  return {
    put: () => Promise.reject(new Error('step checkpoint: no shared-files store is configured')),
    get: () => Promise.resolve(undefined),
    remove: () => Promise.resolve(),
    refOf: () => undefined,
  };
}
