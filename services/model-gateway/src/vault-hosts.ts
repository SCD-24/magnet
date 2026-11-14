import { isUserId } from './deps.js';
import type { Call } from './vault-cas.js';

/** One route of a host index (Vault keys are snake_case, as in platform.v1.HostRoute). */
export interface HostRoute {
  handle: string;
  prefixes: string[];
  agents: string[];
  unscoped_default: boolean;
  respect_existing_auth: boolean;
}

/**
 * User secrets: `creds/<handle>` = {header, value, host} plus a host index `hosts/<host>` =
 * {handle?, routes}. Writes and deletes take the host's remaining routes; none removes the index.
 */
export interface UserSecretStore {
  getHostHandle(userId: string, host: string): Promise<string | undefined>;
  putUserSecret(
    u: string,
    h: string,
    host: string,
    rec: Record<string, string>,
    routes: HostRoute[],
  ): Promise<void>;
  deleteUserSecret(userId: string, handle: string, routes: HostRoute[]): Promise<void>;
  putHostRoutes(userId: string, host: string, routes: HostRoute[]): Promise<void>;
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
  };
}
