import { Code, ConnectError, createContextValues } from '@connectrpc/connect';
import type { HandlerContext } from '@connectrpc/connect';
import type { DeleteSecretRequest, PutSecretRequest } from '@magnet/guard-proto';
import { peerSpiffeId, spiffeId } from '@magnet/service-kit';
import { describe, expect, it, vi } from 'vitest';
import type { GenerateDeps } from './deps.js';
import { createUserSecrets } from './secrets.js';
import { createCredentialStore } from './vault.js';

const UID = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const VALUE = 'fake-secret-value-123';
const HOST = 'api.example.com';
const MAX_LABEL_LENGTH = 63;
const MAX_HOST_LENGTH = 128;
const HOST_TAIL = '.c';

/** A valid DNS host of exactly `total` characters, so only its length can make it invalid. */
const hostOfLength = (total: number): string =>
  `${'a'.repeat(MAX_LABEL_LENGTH)}.${'b'.repeat(total - MAX_LABEL_LENGTH - HOST_TAIL.length - 1)}${HOST_TAIL}`;
const platform = {
  values: createContextValues().set(peerSpiffeId, spiffeId('platform-api')),
} as HandlerContext;
const other = {
  values: createContextValues().set(peerSpiffeId, spiffeId('agent-worker')),
} as HandlerContext;

interface Impl {
  putSecret(req: PutSecretRequest, ctx: HandlerContext): Promise<unknown>;
  deleteSecret(req: DeleteSecretRequest, ctx: HandlerContext): Promise<unknown>;
}

const credPath = (name: string): string => `users/${UID}/creds/user.${name}`;
const hostPath = (host: string): string => `users/${UID}/hosts/${host}`;

/** In-memory Vault KV v2 behind a fetch double. */
function fakeVault() {
  const kv = new Map<string, unknown>();
  const fetchFn = vi.fn(async (url: string, init: RequestInit) => {
    const [, kind, path] = /\/v1\/secret\/(data|metadata)\/(.*)$/.exec(url) ?? [];
    if (init.method === 'POST')
      kv.set(path, (JSON.parse(init.body as string) as { data: unknown }).data);
    else if (init.method === 'DELETE') kv.delete(path);
    else if (kind === 'data' && kv.has(path)) {
      return new Response(JSON.stringify({ data: { data: kv.get(path) } }));
    } else return new Response(JSON.stringify({ errors: [] }), { status: 404 });
    return new Response(null, { status: 204 });
  });
  return { kv, fetchFn };
}

function setup() {
  const { kv, fetchFn } = fakeVault();
  const store = createCredentialStore({
    addr: 'http://vault:8200',
    token: 'tok',
    fetch: fetchFn as unknown as typeof fetch,
  });
  const logger = { info: vi.fn(), warn: vi.fn() };
  const impl = createUserSecrets({ store, logger } as unknown as GenerateDeps) as unknown as Impl;
  return { kv, fetchFn, logger, impl };
}

const put = (over: object = {}) =>
  ({
    userId: UID,
    name: 'github',
    host: HOST,
    scheme: 'bearer',
    header: '',
    username: '',
    value: VALUE,
    ...over,
  }) as PutSecretRequest;
const del = (name: string) => ({ userId: UID, name }) as DeleteSecretRequest;

const codeOf = async (p: Promise<unknown>): Promise<Code> =>
  ConnectError.from(await p.catch((e: unknown) => e)).code;

describe('UserSecrets.PutSecret', () => {
  it.each([
    ['bearer', {}, 'Authorization', `Bearer ${VALUE}`],
    [
      'basic',
      { username: 'alice' },
      'Authorization',
      `Basic ${Buffer.from(`alice:${VALUE}`).toString('base64')}`,
    ],
    ['header', { header: 'X-Api-Key' }, 'X-Api-Key', VALUE],
  ])('writes the formatted record and host index for %s', async (scheme, extra, header, value) => {
    const { kv, impl } = setup();
    await impl.putSecret(put({ scheme, ...extra }), platform);
    expect(kv.get(credPath('github'))).toEqual({ header, value, host: HOST });
    expect(kv.get(hostPath(HOST))).toEqual({ handle: 'user.github' });
  });

  it.each([
    ['uppercase name', { name: 'Git' }],
    ['empty name', { name: '' }],
    ['long name', { name: 'a'.repeat(41) }],
    ['host with port', { host: 'a.example.com:443' }],
    ['wildcard host', { host: '*.example.com' }],
    ['uppercase host', { host: 'API.example.com' }],
    ['host one over the length limit', { host: hostOfLength(MAX_HOST_LENGTH + 1) }],
    ['ipv4 host', { host: '10.0.0.1' }],
    ['bracketed ipv6 host', { host: '[::1]' }],
    ['bad scheme', { scheme: 'digest' }],
    ['header scheme without header', { scheme: 'header' }],
    ['header with space', { scheme: 'header', header: 'X Key' }],
    ['Host header', { scheme: 'header', header: 'host' }],
    ['Cookie header', { scheme: 'header', header: 'Cookie' }],
    ['Proxy-* header', { scheme: 'header', header: 'Proxy-Authorization' }],
    ['basic without username', { scheme: 'basic' }],
    ['basic username with colon', { scheme: 'basic', username: 'a:b' }],
    ['empty value', { value: '' }],
    ['value with newline', { value: 'abc\r\nX-Evil: 1' }],
    ['bad user id', { userId: 'nope' }],
  ])('refuses %s with InvalidArgument and writes nothing', async (_label, over) => {
    const { kv, fetchFn, logger, impl } = setup();
    const err = await impl.putSecret(put(over), platform).catch((e: unknown) => e);
    expect(ConnectError.from(err).code).toBe(Code.InvalidArgument);
    expect(fetchFn).not.toHaveBeenCalled();
    expect(kv.size).toBe(0);
    expect(
      JSON.stringify([String(err), logger.info.mock.calls, logger.warn.mock.calls]),
    ).not.toContain(VALUE);
  });

  it('accepts a host of exactly the length limit', async () => {
    const { kv, impl } = setup();
    const host = hostOfLength(MAX_HOST_LENGTH);
    expect(host).toHaveLength(MAX_HOST_LENGTH);
    await impl.putSecret(put({ host }), platform);
    expect(kv.get(hostPath(host))).toEqual({ handle: 'user.github' });
  });

  it('refuses a second secret for the same host with AlreadyExists', async () => {
    const { kv, impl } = setup();
    await impl.putSecret(put(), platform);
    expect(await codeOf(impl.putSecret(put({ name: 'other' }), platform))).toBe(Code.AlreadyExists);
    expect(kv.has(credPath('other'))).toBe(false);
    expect(kv.get(hostPath(HOST))).toEqual({ handle: 'user.github' });
  });

  it('replaces the value when the same name is re-put for the same host', async () => {
    const { kv, impl } = setup();
    await impl.putSecret(put(), platform);
    await impl.putSecret(put({ value: 'fake-new-value' }), platform);
    expect(kv.get(credPath('github'))).toEqual({
      header: 'Authorization',
      value: 'Bearer fake-new-value',
      host: HOST,
    });
  });

  it('maps a Vault failure to Unavailable without leaking the value', async () => {
    const { fetchFn, logger, impl } = setup();
    fetchFn.mockImplementation(async () => new Response('boom', { status: 500 }));
    const err = await impl.putSecret(put(), platform).catch((e: unknown) => e);
    expect(ConnectError.from(err).code).toBe(Code.Unavailable);
    expect(
      JSON.stringify([String(err), logger.info.mock.calls, logger.warn.mock.calls]),
    ).not.toContain(VALUE);
  });

  it('logs the outcome without the value', async () => {
    const { logger, impl } = setup();
    await impl.putSecret(put(), platform);
    expect(logger.info).toHaveBeenCalled();
    expect(JSON.stringify(logger.info.mock.calls)).not.toContain(VALUE);
  });
});

describe('UserSecrets.DeleteSecret', () => {
  it('removes the record and the host index, and is idempotent', async () => {
    const { kv, impl } = setup();
    await impl.putSecret(put(), platform);
    await impl.deleteSecret(del('github'), platform);
    expect(kv.size).toBe(0);
    await expect(impl.deleteSecret(del('github'), platform)).resolves.toEqual({});
  });

  it('leaves a host index that belongs to another secret', async () => {
    const { kv, impl } = setup();
    await impl.putSecret(put(), platform);
    kv.set(credPath('stale'), { header: 'Authorization', value: 'Bearer x', host: HOST });
    await impl.deleteSecret(del('stale'), platform);
    expect(kv.get(hostPath(HOST))).toEqual({ handle: 'user.github' });
  });

  it('refuses a bad name with InvalidArgument', async () => {
    const { impl } = setup();
    expect(await codeOf(impl.deleteSecret(del('../x'), platform))).toBe(Code.InvalidArgument);
  });
});

describe('UserSecrets caller allowlist', () => {
  it('refuses any caller other than platform-api before touching Vault', async () => {
    const { fetchFn, impl } = setup();
    expect(await codeOf(impl.putSecret(put(), other))).toBe(Code.PermissionDenied);
    expect(await codeOf(impl.deleteSecret(del('github'), other))).toBe(Code.PermissionDenied);
    expect(fetchFn).not.toHaveBeenCalled();
  });
});
