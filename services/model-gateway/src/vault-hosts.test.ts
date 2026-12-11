import { describe, expect, it, vi } from 'vitest';
import { createCredentialStore } from './vault.js';
import type { HostRoute } from './vault.js';
import { StaleHostWriteError } from './vault-hosts.js';
import fixture from '../../../packages/api-contract/src/host-index.fixture.json' with { type: 'json' };

const SECRET = 'sk-ant-super-secret';
const UID = '01HZX3K8M2N4P5Q6R7S8T9V0WX';
const NO_CONTENT = (): Response => new Response(null, { status: 204 });

function reply(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status });
}

describe('user secret host index', () => {
  const HOST = 'api.github.com';
  /** A real store over an in-memory KV v2 keyed by Vault path. */
  function pathVault(beforeCall: (path: string, method: string) => void = () => undefined) {
    const docs = new Map<string, unknown>();
    const versions = new Map<string, number>();
    const f = vi.fn(async (url: string, init: RequestInit) => {
      const path = url.replace(/^.*\/v1\/secret\/(data|metadata)\//, '');
      beforeCall(path, init.method ?? 'GET');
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
      if (init.method === 'DELETE') docs.delete(path);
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
  const routed = fixture.routed.routes as HostRoute[];
  const inject = { header: 'Authorization', value: SECRET };

  it('writes the routed document with the default route handle', async () => {
    const { store, index } = pathVault();
    await store.putUserSecret(UID, 'github-magnet', HOST, inject, routed);
    expect(index()).toEqual(fixture.routed);
  });

  it('omits handle when no all-agents default route exists', async () => {
    const { store, index } = pathVault();
    await store.putHostRoutes(UID, HOST, fixture.routed_without_handle.routes as HostRoute[]);
    expect(index()).toEqual(fixture.routed_without_handle);
  });

  it('putHostRoutes replaces the routes', async () => {
    const { store, index } = pathVault();
    await store.putHostRoutes(UID, HOST, routed);
    await store.putHostRoutes(UID, HOST, routed.slice(1));
    expect(index()).toEqual({ routes: routed.slice(1) });
  });

  it('an empty route list removes the index, on put and on delete', async () => {
    const { store, docs, index } = pathVault();
    await store.putUserSecret(UID, 'github-magnet', HOST, inject, routed);
    await store.putHostRoutes(UID, HOST, []);
    expect(index()).toBeUndefined();
    await store.putUserSecret(UID, 'github-magnet', HOST, inject, routed);
    await store.deleteUserSecret(UID, 'github-magnet', []);
    expect([...docs.keys()]).toEqual([]);
  });

  it('delete keeps the remaining routes', async () => {
    const { store, docs, index } = pathVault();
    await store.putUserSecret(UID, 'github-magnet', HOST, inject, routed);
    await store.deleteUserSecret(UID, 'github-magnet', routed.slice(0, 1));
    expect(index()).toEqual({ handle: 'user.github-default', routes: routed.slice(0, 1) });
    expect(docs.has(`users/${UID}/creds/github-magnet`)).toBe(false);
  });

  it('stores an injections record with a top-level host that delete reads back', async () => {
    const { store, docs, index } = pathVault();
    const injections = [
      { in: 'header' as const, name: 'X-App-Id', value: 'app-42', secret: false },
      { in: 'header' as const, name: 'X-Api-Key', value: SECRET, secret: true },
    ];
    await store.putUserSecret(UID, 'github-magnet', HOST, { injections }, routed);
    expect(docs.get(`users/${UID}/creds/github-magnet`)).toEqual({ injections, host: HOST });
    await store.deleteUserSecret(UID, 'github-magnet', []);
    expect(index()).toBeUndefined();
  });

  it('reads only the entries explicitly marked not secret', async () => {
    const { store, docs } = pathVault();
    docs.set(`users/${UID}/creds/github-magnet`, {
      injections: [
        { in: 'header', name: 'X-App-Id', value: 'app-42', secret: false },
        { in: 'header', name: 'X-Api-Key', value: SECRET, secret: true },
        { in: 'header', name: 'X-Unmarked', value: SECRET },
        { in: 'header', name: 'X-Stringly', value: SECRET, secret: 'false' },
        null,
      ],
      host: HOST,
    });
    expect(await store.getPublicValues(UID, 'github-magnet')).toEqual([
      { name: 'X-App-Id', value: 'app-42' },
    ]);
  });

  it('has no public values for a single-header record and none at all without a record', async () => {
    const { store } = pathVault();
    await store.putUserSecret(UID, 'github-magnet', HOST, inject, routed);
    expect(await store.getPublicValues(UID, 'github-magnet')).toEqual([]);
    expect(await store.getPublicValues(UID, 'missing')).toBeUndefined();
  });

  it('reads the handle back from a legacy document', async () => {
    const { store, docs } = pathVault();
    docs.set(`users/${UID}/hosts/${HOST}`, fixture.legacy);
    expect(await store.getHostHandle(UID, HOST)).toBe('user.github-pat');
  });

  describe('write generation', () => {
    const NEWER = 2_000;
    const OLDER = 1_000;
    const [first, second] = routed;

    it('stores the generation of the last write with the index', async () => {
      const { store, index } = pathVault();
      await store.putHostRoutes(UID, HOST, routed, { generation: OLDER });
      expect(index()).toMatchObject({ routes: routed, generation: OLDER });
    });

    it('refuses a host routes write older than the stored index and keeps the index', async () => {
      const { store, index } = pathVault();
      await store.putHostRoutes(UID, HOST, routed, { generation: NEWER });
      await expect(
        store.putHostRoutes(UID, HOST, [first as HostRoute], { generation: OLDER }),
      ).rejects.toBeInstanceOf(StaleHostWriteError);
      expect(index()).toMatchObject({ routes: routed, generation: NEWER });
    });

    it('refuses a stale put before it stores the credential', async () => {
      const { store, docs } = pathVault();
      await store.putHostRoutes(UID, HOST, routed, { generation: NEWER });
      await expect(
        store.putUserSecret(UID, 'late', HOST, inject, routed, { generation: OLDER }),
      ).rejects.toBeInstanceOf(StaleHostWriteError);
      expect(docs.has(`users/${UID}/creds/late`)).toBe(false);
    });

    it('refuses a stale delete and keeps the credential and the index', async () => {
      const { store, docs, index } = pathVault();
      await store.putUserSecret(UID, 'gh', HOST, inject, routed, { generation: NEWER });
      await expect(
        store.deleteUserSecret(UID, 'gh', [], { generation: OLDER }),
      ).rejects.toBeInstanceOf(StaleHostWriteError);
      expect(docs.has(`users/${UID}/creds/gh`)).toBe(true);
      expect(index()).toMatchObject({ routes: routed });
    });

    it('accepts an equal or newer generation and removes the index on an empty list', async () => {
      const { store, index } = pathVault();
      await store.putHostRoutes(UID, HOST, routed, { generation: OLDER });
      await store.putHostRoutes(UID, HOST, routed, { generation: OLDER });
      await store.putHostRoutes(UID, HOST, [second as HostRoute], { generation: NEWER });
      expect(index()).toMatchObject({ routes: [second], generation: NEWER });
      await store.putHostRoutes(UID, HOST, [], { generation: NEWER + 1 });
      expect(index()).toBeUndefined();
    });

    it('writes unconditionally without a generation, as before', async () => {
      const { store, index } = pathVault();
      await store.putHostRoutes(UID, HOST, routed, { generation: NEWER });
      await store.putHostRoutes(UID, HOST, [first as HostRoute]);
      expect(index()).toEqual({ handle: 'user.github-default', routes: [first] });
    });

    it('ends the Vault calls of a write when its request signal aborts', async () => {
      const { store, f } = pathVault();
      const gone = new AbortController();
      await store.putHostRoutes(UID, HOST, routed, { generation: OLDER, signal: gone.signal });
      const signals = f.mock.calls.map(([, init]) => init.signal as AbortSignal);
      expect(signals.length).toBeGreaterThan(0);
      expect(signals.some((s) => s.aborted)).toBe(false);
      gone.abort();
      expect(signals.every((s) => s.aborted)).toBe(true);
    });

    it('re-reads after losing a compare-and-set race and then refuses as stale', async () => {
      const path = `users/${UID}/hosts/${HOST}`;
      const { store, docs, versions, index } = pathVault((at, method) => {
        if (method !== 'POST' || at !== path || versions.get(path) === 2) return;
        // A newer writer lands between our read and our write.
        docs.set(path, { routes: routed, generation: NEWER });
        versions.set(path, 2);
      });
      await expect(
        store.putHostRoutes(UID, HOST, [first as HostRoute], { generation: OLDER }),
      ).rejects.toBeInstanceOf(StaleHostWriteError);
      expect(index()).toMatchObject({ routes: routed, generation: NEWER });
    });
  });
});
