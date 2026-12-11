import { vi } from 'vitest';
import { createCredentialStore } from './vault.js';

export const UID = '01HZX3K8M2N4P5Q6R7S8T9V0WX';
export const HOST = 'api.github.com';
const NO_CONTENT = (): Response => new Response(null, { status: 204 });

function reply(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status });
}

/** A real store over an in-memory KV v2 keyed by Vault path. */
export function pathVault(
  beforeCall: (path: string, method: string) => void | Promise<void> = () => undefined,
) {
  const docs = new Map<string, unknown>();
  const versions = new Map<string, number>();
  const f = vi.fn(async (url: string, init: RequestInit) => {
    const path = url.replace(/^.*\/v1\/secret\/(data|metadata)\//, '');
    await beforeCall(path, init.method ?? 'GET');
    const version = versions.get(path) ?? 0;
    if (init.method === 'POST') {
      const body = JSON.parse(init.body as string) as {
        data: unknown;
        options?: { cas: number };
      };
      if (body.options !== undefined && body.options.cas !== version) return reply({}, 400);
      docs.set(path, body.data);
      versions.set(path, version + 1);
    }
    if (init.method === 'DELETE') {
      docs.delete(path);
      versions.delete(path); // a metadata DELETE drops every version
    }
    if (init.method !== 'GET') return NO_CONTENT();
    if (!docs.has(path)) return reply({ errors: [] }, 404);
    return reply({ data: { data: docs.get(path), metadata: { version } } });
  });
  const store = createCredentialStore({
    addr: 'http://vault:8200',
    token: 'tok',
    fetch: f as unknown as typeof fetch,
  });
  return { store, docs, versions, f, index: () => docs.get(`users/${UID}/hosts/${HOST}`) };
}
