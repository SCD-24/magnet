import { isUserId } from './deps.js';
import {
  CAS_MAX_ATTEMPTS,
  ConnectionWriteConflictError,
  casWrite,
  readVersioned,
} from './vault-cas.js';
import type { Call } from './vault-cas.js';

export interface HostRoute {
  handle: string;
  prefixes: string[];
  agents: string[];
  unscoped_default: boolean;
  respect_existing_auth: boolean;
  ask_each_time: boolean;
}

export interface InjectionEntry {
  in: 'header';
  name: string;
  value: string;
  secret: boolean;
}

export type UserSecretRecord = { header: string; value: string } | { injections: InjectionEntry[] };

export type PublicValue = Pick<InjectionEntry, 'name' | 'value'>;

export class StaleHostWriteError extends Error {
  constructor() {
    super('host index write is older than the stored index');
    this.name = 'StaleHostWriteError';
  }
}

export interface WriteGuard {
  generation?: number;
  signal?: AbortSignal;
}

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
  getPublicValues(userId: string, handle: string): Promise<PublicValue[] | undefined>;
}

export interface KvIo {
  readSecret(call: Call, path: string): Promise<Record<string, unknown> | undefined>;
  removeSecret(call: Call, path: string): Promise<void>;
  secretPath(userId: string, provider: string, dir: string): string;
}

function legacyHandle(routes: HostRoute[]): { handle?: string } {
  const all = routes.find((r) => r.agents.length === 0 && r.prefixes.length === 0);
  return all ? { handle: all.handle } : {};
}

function userPath(kv: KvIo, userId: string, dir: 'creds' | 'hosts', segment: string): string {
  if (!isUserId(userId) || !/^[a-z0-9][a-z0-9.-]*$/.test(segment)) throw new Error('invalid ref');
  return kv.secretPath(userId, segment, dir);
}

const isStale = (doc: Record<string, unknown> | undefined, generation: number): boolean =>
  typeof doc?.generation === 'number' && doc.generation > generation;

async function checkNotStale(call: Call, path: string, generation: number): Promise<void> {
  if (generation > 0 && isStale((await readVersioned(call, path)).data, generation)) {
    throw new StaleHostWriteError();
  }
}

function storedGeneration(data: Record<string, unknown> | undefined, generation: number): number {
  if (generation > 0) return generation;
  return typeof data?.generation === 'number' ? data.generation : 0;
}

const withGeneration = (generation: number): { generation?: number } =>
  generation > 0 ? { generation } : {};

interface Written {
  version: number;
  created: boolean;
}

async function writeGuarded(
  call: Call,
  kv: KvIo,
  path: string,
  generation: number,
  next: (stored: number) => object | undefined,
): Promise<Written | undefined> {
  for (let attempt = 0; attempt < CAS_MAX_ATTEMPTS; attempt += 1) {
    const { data, version } = await readVersioned(call, path);
    if (generation > 0 && isStale(data, generation)) throw new StaleHostWriteError();
    const doc = next(storedGeneration(data, generation));
    if (doc === undefined) {
      if (data !== undefined) await kv.removeSecret(call, path);
      return undefined;
    }
    if (await casWrite(call, path, doc, version)) {
      return { version: version + 1, created: data === undefined };
    }
  }
  throw new ConnectionWriteConflictError();
}

function writeIndexGuarded(
  call: Call,
  kv: KvIo,
  path: string,
  routes: HostRoute[],
  generation: number,
): Promise<void> {
  const next = (stored: number): object | undefined => {
    if (routes.length > 0) return { ...legacyHandle(routes), routes, ...withGeneration(stored) };
    return stored > 0 ? { routes: [], generation: stored } : undefined;
  };
  return writeGuarded(call, kv, path, generation, next).then(() => undefined);
}

function callWith(call: Call, signal: AbortSignal | undefined): Call {
  if (signal === undefined) return call;
  return (kind, path, method, body) => call(kind, path, method, body, signal);
}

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

async function removeOwnRecord(
  call: Call,
  kv: KvIo,
  path: string,
  own: { version: number; generation: number },
): Promise<void> {
  const { data, version } = await readVersioned(call, path);
  if (version === own.version && data?.generation === own.generation) {
    await kv.removeSecret(call, path);
  }
}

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
  const credPath = path(w.userId, 'creds', w.handle);
  const written = await writeGuarded(c, kv, credPath, generation, (stored) => ({
    ...record,
    ...withGeneration(stored),
  }));
  try {
    await writeIndexGuarded(c, kv, index, routes, generation);
  } catch (err) {
    if (err instanceof StaleHostWriteError && written?.created === true) {
      await removeOwnRecord(c, kv, credPath, { version: written.version, generation });
    }
    throw err;
  }
}

async function deleteWithIndex(
  c: Call,
  kv: KvIo,
  path: Paths,
  at: { userId: string; handle: string },
  [routes, generation]: [HostRoute[], number],
): Promise<void> {
  const credPath = path(at.userId, 'creds', at.handle);
  const stored = (await readVersioned(c, credPath)).data;
  if (generation > 0 && isStale(stored, generation)) throw new StaleHostWriteError();
  const host = stored?.host;
  if (typeof host === 'string') {
    await writeIndexGuarded(c, kv, path(at.userId, 'hosts', host), routes, generation);
  }
  if (generation > 0 && isStale((await readVersioned(c, credPath)).data, generation)) {
    throw new StaleHostWriteError();
  }
  await kv.removeSecret(c, credPath);
}

function guarded(call: Call, guard: WriteGuard): { c: Call; generation: number } {
  return { c: callWith(call, guard.signal), generation: guard.generation ?? 0 };
}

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
