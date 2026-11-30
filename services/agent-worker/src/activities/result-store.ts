/** Where checkpointed tool results over the inline limit are kept (see checkpoint.ts). */
import { createHash } from 'node:crypto';
import { ObjectStoreError, type SharedFilesStore } from '@magnet/db';

const REF_PATTERN = /^[0-9a-f]{64}$/;
const HTTP_NOT_FOUND = 404;
/** Object-key prefix of checkpointed tool results in the shared-files bucket. */
export const CHECKPOINT_OBJECT_PREFIX = 'step-checkpoints';
const RESULT_CONTENT_TYPE = 'text/plain; charset=utf-8';

/**
 * Durable home of tool results too large to travel inside the heartbeat details. It must be
 * reachable from every worker: a retried activity may run on another host than the one that saved.
 */
export interface ResultStore {
  /** Store `content` under `key`; returns the reference to read it back with. */
  put(key: string, content: string): Promise<string>;
  /** The stored content, or undefined when the reference no longer resolves. */
  get(ref: string): Promise<string | undefined>;
  /** Forget a stored result; a missing reference is not an error. */
  remove(ref: string): Promise<void>;
  /**
   * The reference `put(key, …)` returns, so content is found again by its key alone (a retry has
   * nothing else to go by). Undefined when the store keeps nothing.
   */
  refOf(key: string): string | undefined;
}

/** Result store keeping results in the process memory (the test double; lost on restart). */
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
    // A missing object means the checkpoint is unusable; any other failure is worth a retry.
    if (error instanceof ObjectStoreError && error.status === HTTP_NOT_FOUND) return undefined;
    throw error;
  }
}

/**
 * Result store in the shared-files object store (the `magnet-shared` bucket, the same S3 client
 * platform-api uses), under `step-checkpoints/<sha256 of the key>`. Every worker reaches the same
 * bucket, so a retry that lands on another worker resolves the reference.
 * @param store - the shared-files object store.
 */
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

/**
 * Result store used when no shared-files store is configured: results over the inline limit cannot
 * be checkpointed, so the save of such a round fails and a retry redoes the round instead.
 */
export function unavailableResultStore(): ResultStore {
  return {
    put: () => Promise.reject(new Error('step checkpoint: no shared-files store is configured')),
    get: () => Promise.resolve(undefined),
    remove: () => Promise.resolve(),
    refOf: () => undefined,
  };
}
