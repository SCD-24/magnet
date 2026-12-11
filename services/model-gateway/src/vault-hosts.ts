import { isUserId } from './deps.js';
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

/**
 * User secrets: `creds/<handle>` = {header, value, host} or {injections, host}, plus a host index
 * `hosts/<host>` = {handle?, routes}. Writes and deletes take the host's remaining routes; none
 * removes the index.
 */
export interface UserSecretStore {
  getHostHandle(userId: string, host: string): Promise<string | undefined>;
  putUserSecret(
    u: string,
    h: string,
    host: string,
    rec: UserSecretRecord,
    routes: HostRoute[],
  ): Promise<void>;
  deleteUserSecret(userId: string, handle: string, routes: HostRoute[]): Promise<void>;
  putHostRoutes(userId: string, host: string, routes: HostRoute[]): Promise<void>;
  /** The record's non-secret values; undefined when there is no record. */
  getPublicValues(userId: string, handle: string): Promise<PublicValue[] | undefined>;
}

/** The Vault KV primitives the host index is built on, supplied by the credential store. */
export interface KvIo {
  readSecret(call: Call, path: string): Promise<Record<string, unknown> | undefined>;
  writeSecret(call: Call, path: string, data: object): Promise<void>;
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

async function writeIndex(call: Call, kv: KvIo, path: string, routes: HostRoute[]): Promise<void> {
  if (routes.length === 0) await kv.removeSecret(call, path);
  else await kv.writeSecret(call, path, { ...legacyHandle(routes), routes });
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

/**
 * User secret operations over Vault KV.
 * @param call - the Vault call function.
 * @param kv - the KV primitives of the credential store.
 * @returns the user secret store.
 */
export function userSecretApi(call: Call, kv: KvIo): UserSecretStore {
  const path = (u: string, dir: 'creds' | 'hosts', segment: string): string =>
    userPath(kv, u, dir, segment);
  return {
    async getHostHandle(userId, host) {
      const handle = (await kv.readSecret(call, path(userId, 'hosts', host)))?.handle;
      return typeof handle === 'string' ? handle : undefined;
    },
    async putUserSecret(userId, handle, host, inject, routes) {
      await kv.writeSecret(call, path(userId, 'creds', handle), { ...inject, host });
      await writeIndex(call, kv, path(userId, 'hosts', host), routes);
    },
    async deleteUserSecret(userId, handle, routes) {
      const credPath = path(userId, 'creds', handle);
      const host = (await kv.readSecret(call, credPath))?.host;
      if (typeof host === 'string') await writeIndex(call, kv, path(userId, 'hosts', host), routes);
      await kv.removeSecret(call, credPath);
    },
    putHostRoutes: (userId, host, routes) =>
      writeIndex(call, kv, path(userId, 'hosts', host), routes),
    getPublicValues: (userId, handle) => readPublicValues(call, kv, path(userId, 'creds', handle)),
  };
}
