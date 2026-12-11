import { isUserId } from './deps.js';
import {
  CAS_MAX_ATTEMPTS,
  ConnectionWriteConflictError,
  casWrite,
  readVersioned,
} from './vault-cas.js';
import type { Call } from './vault-cas.js';

/** One route of a host index (Vault keys are snake_case, as in platform.v1.HostRoute). */
export interface HostRoute {
  handle: string;
  prefixes: string[];
  agents: string[];
  unscoped_default: boolean;
  respect_existing_auth: boolean;
  /** "Ask me each time" (#45): injected only while a secret window is open. Absent in older documents: false. */
  ask_each_time: boolean;
}

/** One header of a multi-header record; only a `secret: false` value may be read back. */
export interface InjectionEntry {
  in: 'header';
  name: string;
  value: string;
  secret: boolean;
}

/** What a user secret injects: one pre-formatted header, or a list of them. */
export type UserSecretRecord = { header: string; value: string } | { injections: InjectionEntry[] };

/** A non-secret value of a multi-header record. */
export type PublicValue = Pick<InjectionEntry, 'name' | 'value'>;

/** Thrown when a host index write carries an older generation than the stored index: it lost the race. */
export class StaleHostWriteError extends Error {
  constructor() {
    super('host index write is older than the stored index');
    this.name = 'StaleHostWriteError';
  }
}

/**
 * What a write may carry besides its data. `generation` orders the writes of one (user, host): a
 * write below the stored generation of the index (or of the credential record it writes) is
 * refused with {@link StaleHostWriteError}; 0 or absent skips that check, and keeps the stored
 * generation. `signal` ends the Vault calls of the write when the request is gone.
 */
export interface WriteGuard {
  generation?: number;
  signal?: AbortSignal;
}

/**
 * User secrets: `creds/<handle>` = {header, value, host, generation?} or {injections, host,
 * generation?}, plus a host index `hosts/<host>` = {handle?, routes, generation?}. Writes and
 * deletes take the host's remaining routes; none leaves `{routes: [], generation}` (the egress
 * proxy reads it as no route), or removes the index when there is no generation to keep.
 */
export interface UserSecretStore {
  getHostHandle(userId: string, host: string): Promise<string | undefined>;
  putUserSecret(
    u: string,
    h: string,
    host: string,
    rec: UserSecretRecord,
    routes: HostRoute[],
    guard?: WriteGuard,
  ): Promise<void>;
  deleteUserSecret(
    userId: string,
    handle: string,
    routes: HostRoute[],
    guard?: WriteGuard,
  ): Promise<void>;
  putHostRoutes(
    userId: string,
    host: string,
    routes: HostRoute[],
    guard?: WriteGuard,
  ): Promise<void>;
  /** The record's non-secret values; undefined when there is no record. */
  getPublicValues(userId: string, handle: string): Promise<PublicValue[] | undefined>;
}

/** The Vault KV primitives the user secrets are built on (writes go through check-and-set), supplied by the credential store. */
export interface KvIo {
  readSecret(call: Call, path: string): Promise<Record<string, unknown> | undefined>;
  removeSecret(call: Call, path: string): Promise<void>;
  secretPath(userId: string, provider: string, dir: string): string;
}

/** The legacy `handle` key: the all-agents default route's handle, when there is one. */
function legacyHandle(routes: HostRoute[]): { handle?: string } {
  const all = routes.find((r) => r.agents.length === 0 && r.prefixes.length === 0);
  return all ? { handle: all.handle } : {};
}

/** Vault path for a user secret record or host index; the segment is validated first. */
function userPath(kv: KvIo, userId: string, dir: 'creds' | 'hosts', segment: string): string {
  if (!isUserId(userId) || !/^[a-z0-9][a-z0-9.-]*$/.test(segment)) throw new Error('invalid ref');
  return kv.secretPath(userId, segment, dir);
}

const isStale = (doc: Record<string, unknown> | undefined, generation: number): boolean =>
  typeof doc?.generation === 'number' && doc.generation > generation;

/** Refuse before anything is written when the stored index is newer than this write. */
async function checkNotStale(call: Call, path: string, generation: number): Promise<void> {
  if (generation > 0 && isStale((await readVersioned(call, path)).data, generation)) {
    throw new StaleHostWriteError();
  }
}

/** The generation a document is stored with: this write's, else (generation 0) the stored one. */
function storedGeneration(data: Record<string, unknown> | undefined, generation: number): number {
  if (generation > 0) return generation;
  return typeof data?.generation === 'number' ? data.generation : 0;
}

const withGeneration = (generation: number): { generation?: number } =>
  generation > 0 ? { generation } : {};

/**
 * Write the document `next` builds at `path` only while the stored one is no newer than
 * `generation`, with check-and-set on its KV version: a write that lost a race re-reads and either
 * goes on or is refused as stale, so a request that timed out and lands late cannot overwrite a
 * newer document. Generation 0 skips the staleness check, but keeps the stored generation. `next`
 * gets the generation to store and returns the document, or undefined to remove the secret.
 */
async function writeGuarded(
  call: Call,
  kv: KvIo,
  path: string,
  generation: number,
  next: (stored: number) => object | undefined,
): Promise<void> {
  for (let attempt = 0; attempt < CAS_MAX_ATTEMPTS; attempt += 1) {
    const { data, version } = await readVersioned(call, path);
    if (generation > 0 && isStale(data, generation)) throw new StaleHostWriteError();
    const doc = next(storedGeneration(data, generation));
    if (doc === undefined) return data === undefined ? undefined : kv.removeSecret(call, path);
    if (await casWrite(call, path, doc, version)) return;
  }
  throw new ConnectionWriteConflictError();
}

/**
 * Write the host index under {@link writeGuarded}. An empty route list leaves a placeholder
 * `{routes: [], generation}` (the egress proxy reads it as no route), so a write older than the
 * removal that lands afterwards is still refused; with no generation to keep, the index is removed.
 */
function writeIndexGuarded(
  call: Call,
  kv: KvIo,
  path: string,
  routes: HostRoute[],
  generation: number,
): Promise<void> {
  return writeGuarded(call, kv, path, generation, (stored) => {
    if (routes.length > 0) return { ...legacyHandle(routes), routes, ...withGeneration(stored) };
    return stored > 0 ? { routes: [], generation: stored } : undefined;
  });
}

/** The Vault calls of one write: they end with the request's signal as well as their own deadline. */
function callWith(call: Call, signal: AbortSignal | undefined): Call {
  if (signal === undefined) return call;
  return (kind, path, method, body) => call(kind, path, method, body, signal);
}

/** Only entries explicitly marked `secret: false` are public; anything else stays hidden. */
function publicValues(injections: unknown): PublicValue[] {
  if (!Array.isArray(injections)) return [];
  return (injections as (Partial<InjectionEntry> | null)[]).flatMap((entry) => {
    const { name, value, secret } = entry ?? {};
    const readable = secret === false && typeof name === 'string' && typeof value === 'string';
    return readable ? [{ name, value }] : [];
  });
}

async function readPublicValues(
  call: Call,
  kv: KvIo,
  path: string,
): Promise<PublicValue[] | undefined> {
  const record = await kv.readSecret(call, path);
  return record && publicValues(record.injections);
}

type Paths = (u: string, dir: 'creds' | 'hosts', segment: string) => string;

/** Check the index, store the credential and then the index: both writes refuse a stale generation. */
async function putWithIndex(
  c: Call,
  kv: KvIo,
  path: Paths,
  w: { userId: string; handle: string; host: string; inject: UserSecretRecord },
  [routes, generation]: [HostRoute[], number],
): Promise<void> {
  const index = path(w.userId, 'hosts', w.host);
  await checkNotStale(c, index, generation);
  const record = { ...w.inject, host: w.host };
  await writeGuarded(c, kv, path(w.userId, 'creds', w.handle), generation, (stored) => ({
    ...record,
    ...withGeneration(stored),
  }));
  await writeIndexGuarded(c, kv, index, routes, generation);
}

async function deleteWithIndex(
  c: Call,
  kv: KvIo,
  path: Paths,
  at: { userId: string; handle: string },
  [routes, generation]: [HostRoute[], number],
): Promise<void> {
  const credPath = path(at.userId, 'creds', at.handle);
  const host = (await kv.readSecret(c, credPath))?.host;
  if (typeof host === 'string') {
    await writeIndexGuarded(c, kv, path(at.userId, 'hosts', host), routes, generation);
  }
  await kv.removeSecret(c, credPath);
}

/** The Vault calls and the generation of one write: the request's signal and generation, if any. */
function guarded(call: Call, guard: WriteGuard): { c: Call; generation: number } {
  return { c: callWith(call, guard.signal), generation: guard.generation ?? 0 };
}

/**
 * User secret operations over Vault KV.
 * @param call - the Vault call function.
 * @param kv - the KV primitives of the credential store.
 * @returns the user secret store.
 */
export function userSecretApi(call: Call, kv: KvIo): UserSecretStore {
  const path: Paths = (u, dir, segment) => userPath(kv, u, dir, segment);
  return {
    async getHostHandle(userId, host) {
      const handle = (await kv.readSecret(call, path(userId, 'hosts', host)))?.handle;
      return typeof handle === 'string' ? handle : undefined;
    },
    putUserSecret(userId, handle, host, inject, routes, guard = {}) {
      const { c, generation } = guarded(call, guard);
      return putWithIndex(c, kv, path, { userId, handle, host, inject }, [routes, generation]);
    },
    deleteUserSecret(userId, handle, routes, guard = {}) {
      const { c, generation } = guarded(call, guard);
      return deleteWithIndex(c, kv, path, { userId, handle }, [routes, generation]);
    },
    putHostRoutes(userId, host, routes, guard = {}) {
      const { c, generation } = guarded(call, guard);
      return writeIndexGuarded(c, kv, path(userId, 'hosts', host), routes, generation);
    },
    getPublicValues: (userId, handle) => readPublicValues(call, kv, path(userId, 'creds', handle)),
  };
}
