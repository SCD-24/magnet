/** Test support of the files source: an in-memory object store that records every call. */
import { Readable } from 'node:stream';
import { ObjectStoreError } from '@magnet/db';
import type { SharedFilesStore } from '@magnet/db';

const HTTP_NOT_FOUND = 404;

/** One call the store received. */
export type StoreCall =
  | { op: 'get'; key: string }
  | { op: 'put'; key: string; contentType: string }
  | { op: 'delete'; key: string };

/** An in-memory SharedFilesStore with its call log and a switch that makes `get` fail. */
export interface RecordingStore extends SharedFilesStore {
  /** Every call in the order received. */
  readonly calls: StoreCall[];
  /** The objects by key. */
  readonly objects: Map<string, Uint8Array>;
  /** When true, `get` rejects with an ObjectStoreError that has no status (store unreachable). */
  failGet: boolean;
}

/**
 * An in-memory store holding `objects`. `get` of a missing key rejects with ObjectStoreError
 * status 404, as the S3 store does.
 * @param objects - the initial objects by key; strings are stored as UTF-8.
 * @returns the store.
 */
export function recordingStore(objects: Record<string, Uint8Array | string> = {}): RecordingStore {
  const held = new Map<string, Uint8Array>();
  for (const [key, body] of Object.entries(objects)) {
    held.set(key, typeof body === 'string' ? new TextEncoder().encode(body) : body);
  }
  const store: RecordingStore = {
    calls: [],
    objects: held,
    failGet: false,
    async get(key) {
      store.calls.push({ op: 'get', key });
      if (store.failGet) throw new ObjectStoreError('object store unreachable');
      const body = held.get(key);
      if (body === undefined) {
        throw new ObjectStoreError(`object ${key} not found`, HTTP_NOT_FOUND);
      }
      return Readable.from([Buffer.from(body)]);
    },
    async put(key, body, contentType) {
      store.calls.push({ op: 'put', key, contentType });
      held.set(key, new Uint8Array(body));
    },
    async delete(key) {
      store.calls.push({ op: 'delete', key });
      held.delete(key);
    },
  };
  return store;
}
