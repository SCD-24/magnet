import { Code, ConnectError, createContextValues } from '@connectrpc/connect';
import type { HandlerContext } from '@connectrpc/connect';
import type {
  DeleteSecretRequest,
  HostRoute,
  PutHostRoutesRequest,
  PutSecretRequest,
} from '@magnet/guard-proto';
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
const AGENT = '01ARZ3NDEKTSV4RRFFQ69G5FAW';
const AGENT_2 = '01ARZ3NDEKTSV4RRFFQ69G5FAX';
const SECRET_PATH = '/private-org/private-repo';
const MAX_PREFIXES = 8;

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
  putHostRoutes(req: PutHostRoutesRequest, ctx: HandlerContext): Promise<unknown>;
}

const route = (over: Partial<HostRoute> = {}) =>
  ({
    handle: 'user.github',
    prefixes: [],
    agents: [],
    unscopedDefault: false,
    respectExistingAuth: false,
    ...over,
  }) as HostRoute;
/** The Vault (snake_case) shape of {@link route}'s defaults. */
const stored = (over: object = {}) => ({
  handle: 'user.github',
  prefixes: [],
  agents: [],
  unscoped_default: false,
  respect_existing_auth: false,
  ...over,
});
const logsOf = (logger: {
  info: { mock: { calls: unknown[] } };
  warn: { mock: { calls: unknown[] } };
}) => JSON.stringify([logger.info.mock.calls, logger.warn.mock.calls]);

/** The header names a scheme-header secret may never set (case-insensitive), plus a proxy-* name. */
const BLOCKED_HEADERS = [
  'host',
  'content-length',
  'transfer-encoding',
  'connection',
  'keep-alive',
  'te',
  'trailer',
  'upgrade',
  'expect',
  'cookie',
  'x-execution-token',
  'proxy-x-custom',
];
const mixedCase = (name: string): string =>
  [...name].map((c, i) => (i % 2 ? c.toUpperCase() : c)).join('');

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
    routes: [route()],
    ...over,
  }) as PutSecretRequest;
const del = (name: string, routes: HostRoute[] = []) =>
  ({ userId: UID, name, routes }) as DeleteSecretRequest;
const putRoutes = (over: object = {}) =>
  ({ userId: UID, host: HOST, routes: [route()], ...over }) as PutHostRoutesRequest;

const codeOf = async (p: Promise<unknown>): Promise<Code> =>
  ConnectError.from(await p.catch((e: unknown) => e)).code;

const ROUTE_REFUSALS: [string, object][] = [
  ['route handle without user. prefix', { routes: [route({ handle: 'github' })] }],
  ['prefix without leading slash', { routes: [route({ prefixes: ['a'] })] }],
  ['prefix with trailing slash', { routes: [route({ prefixes: ['/a/'] })] }],
  ['prefix with dot segment', { routes: [route({ prefixes: ['/a/../b'] })] }],
  ['prefix with percent-encoding', { routes: [route({ prefixes: ['/a%2Fb'] })] }],
  [
    'uppercase prefix on a case-folded host',
    { host: 'api.github.com', routes: [route({ prefixes: ['/Org'] })] },
  ],
  ['agent id that is not a ULID', { routes: [route({ agents: ['agent-1'] })] }],
  [
    'more prefixes than the limit',
    { routes: [route({ prefixes: Array.from({ length: MAX_PREFIXES + 1 }, (_, i) => `/p${i}`) })] },
  ],
  ['two all-agents default routes', { routes: [route(), route({ handle: 'user.other' })] }],
  [
    'two routes sharing a prefix for the same agent',
    {
      routes: [
        route({ prefixes: ['/a'], agents: [AGENT] }),
        route({ handle: 'user.other', prefixes: ['/a'], agents: [AGENT, AGENT_2] }),
      ],
    },
  ],
  [
    'two routes sharing the default key (unscoped_default and no prefix)',
    {
      routes: [route({ prefixes: ['/a'], unscopedDefault: true }), route({ handle: 'user.other' })],
    },
  ],
];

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
    expect(kv.get(hostPath(HOST))).toEqual({ handle: 'user.github', routes: [stored()] });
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
    ...ROUTE_REFUSALS,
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

  it.each(BLOCKED_HEADERS.flatMap((name) => [[name], [mixedCase(name)]]))(
    'refuses the blocked header %s with InvalidArgument and writes nothing',
    async (header) => {
      const { kv, fetchFn, impl } = setup();
      expect(await codeOf(impl.putSecret(put({ scheme: 'header', header }), platform))).toBe(
        Code.InvalidArgument,
      );
      expect(fetchFn).not.toHaveBeenCalled();
      expect(kv.size).toBe(0);
    },
  );

  it.each(['Authorization', 'X-Api-Key'])('accepts the header %s', async (header) => {
    const { kv, impl } = setup();
    await impl.putSecret(put({ scheme: 'header', header }), platform);
    expect(kv.get(credPath('github'))).toEqual({ header, value: VALUE, host: HOST });
  });

  it('accepts a host of exactly the length limit', async () => {
    const { kv, impl } = setup();
    const host = hostOfLength(MAX_HOST_LENGTH);
    expect(host).toHaveLength(MAX_HOST_LENGTH);
    await impl.putSecret(put({ host }), platform);
    expect(kv.get(hostPath(host))).toEqual({ handle: 'user.github', routes: [stored()] });
  });

  it('accepts a second secret on the same host and writes the whole route list', async () => {
    const { kv, impl } = setup();
    const routes = [route(), route({ handle: 'user.other', prefixes: ['/x'], agents: [AGENT] })];
    await impl.putSecret(put(), platform);
    await impl.putSecret(put({ name: 'other', routes }), platform);
    expect(kv.has(credPath('other'))).toBe(true);
    expect(kv.get(hostPath(HOST))).toEqual({
      handle: 'user.github',
      routes: [stored(), stored({ handle: 'user.other', prefixes: ['/x'], agents: [AGENT] })],
    });
  });

  it('accepts routes that share a prefix but serve disjoint agents', async () => {
    const { kv, impl } = setup();
    const routes = [
      route({ prefixes: ['/a'], agents: [AGENT] }),
      route({ handle: 'user.other', prefixes: ['/a'], agents: [AGENT_2] }),
    ];
    await impl.putSecret(put({ routes }), platform);
    expect(kv.has(hostPath(HOST))).toBe(true);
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

  it('logs handle and host but never prefixes, agents or the value', async () => {
    const { logger, impl } = setup();
    await impl.putSecret(
      put({ routes: [route({ prefixes: [SECRET_PATH], agents: [AGENT] })] }),
      platform,
    );
    const logs = logsOf(logger);
    expect(logs).toContain('user.github');
    expect(logs).toContain(HOST);
    for (const hidden of [SECRET_PATH, AGENT, VALUE]) expect(logs).not.toContain(hidden);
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
    await impl.deleteSecret(del('stale', [route()]), platform);
    expect(kv.get(hostPath(HOST))).toEqual({ handle: 'user.github', routes: [stored()] });
  });

  it('refuses conflicting remaining routes and keeps the record', async () => {
    const { kv, impl } = setup();
    await impl.putSecret(put(), platform);
    const routes = [route(), route({ handle: 'user.other' })];
    expect(await codeOf(impl.deleteSecret(del('github', routes), platform))).toBe(
      Code.InvalidArgument,
    );
    expect(kv.has(credPath('github'))).toBe(true);
  });

  it('refuses a bad name with InvalidArgument', async () => {
    const { impl } = setup();
    expect(await codeOf(impl.deleteSecret(del('../x'), platform))).toBe(Code.InvalidArgument);
  });
});

describe('UserSecrets.PutHostRoutes', () => {
  it('rewrites the host index', async () => {
    const { kv, impl } = setup();
    const routes = [route({ prefixes: ['/a'], respectExistingAuth: true })];
    await expect(impl.putHostRoutes(putRoutes({ routes }), platform)).resolves.toEqual({});
    expect(kv.get(hostPath(HOST))).toEqual({
      routes: [stored({ prefixes: ['/a'], respect_existing_auth: true })],
    });
  });

  it('removes the index when the route list is empty', async () => {
    const { kv, impl } = setup();
    await impl.putHostRoutes(putRoutes(), platform);
    await impl.putHostRoutes(putRoutes({ routes: [] }), platform);
    expect(kv.has(hostPath(HOST))).toBe(false);
  });

  it.each([
    ['bad user id', { userId: 'nope' }],
    ['bad host', { host: 'A.example.com' }],
    ...ROUTE_REFUSALS,
  ])('refuses %s with InvalidArgument and writes nothing', async (_label, over) => {
    const { kv, fetchFn, impl } = setup();
    expect(await codeOf(impl.putHostRoutes(putRoutes(over), platform))).toBe(Code.InvalidArgument);
    expect(fetchFn).not.toHaveBeenCalled();
    expect(kv.size).toBe(0);
  });

  it('logs the host but never prefixes or agents', async () => {
    const { logger, impl } = setup();
    await impl.putHostRoutes(
      putRoutes({ routes: [route({ prefixes: [SECRET_PATH], agents: [AGENT] })] }),
      platform,
    );
    const logs = logsOf(logger);
    expect(logs).toContain(HOST);
    for (const hidden of [SECRET_PATH, AGENT]) expect(logs).not.toContain(hidden);
  });
});

describe('UserSecrets caller allowlist', () => {
  it('refuses any caller other than platform-api before touching Vault', async () => {
    const { fetchFn, impl } = setup();
    expect(await codeOf(impl.putSecret(put(), other))).toBe(Code.PermissionDenied);
    expect(await codeOf(impl.deleteSecret(del('github'), other))).toBe(Code.PermissionDenied);
    expect(await codeOf(impl.putHostRoutes(putRoutes(), other))).toBe(Code.PermissionDenied);
    expect(fetchFn).not.toHaveBeenCalled();
  });
});
