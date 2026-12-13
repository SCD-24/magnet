import { ConnectError, createContextValues } from '@connectrpc/connect';
import type { Code, HandlerContext } from '@connectrpc/connect';
import type {
  DeleteSecretRequest,
  GetPublicValuesRequest,
  HostRoute,
  PutHostRoutesRequest,
  PutSecretRequest,
  SecretInjection,
} from '@magnet/guard-proto';
import { peerSpiffeId, spiffeId } from '@magnet/service-kit';
import type { Mock } from 'vitest';
import { vi } from 'vitest';
import type { GenerateDeps } from './deps.js';
import { createUserSecrets } from './secrets.js';
import { createCredentialStore } from './vault.js';

export const UID = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
export const VALUE = 'fake-secret-value-123';
export const HOST = 'api.example.com';
export const MAX_LABEL_LENGTH = 63;
export const MAX_HOST_LENGTH = 128;
export const HOST_TAIL = '.c';
export const AGENT = '01ARZ3NDEKTSV4RRFFQ69G5FAW';
export const AGENT_2 = '01ARZ3NDEKTSV4RRFFQ69G5FAX';
export const SECRET_PATH = '/private-org/private-repo';
export const MAX_PREFIXES = 8;

/** A valid DNS host of exactly `total` characters, so only its length can make it invalid. */
export const hostOfLength = (total: number): string =>
  `${'a'.repeat(MAX_LABEL_LENGTH)}.${'b'.repeat(total - MAX_LABEL_LENGTH - HOST_TAIL.length - 1)}${HOST_TAIL}`;
export const platform = {
  values: createContextValues().set(peerSpiffeId, spiffeId('platform-api')),
} as HandlerContext;
export const other = {
  values: createContextValues().set(peerSpiffeId, spiffeId('agent-worker')),
} as HandlerContext;

export interface Impl {
  putSecret(req: PutSecretRequest, ctx: HandlerContext): Promise<unknown>;
  deleteSecret(req: DeleteSecretRequest, ctx: HandlerContext): Promise<unknown>;
  putHostRoutes(req: PutHostRoutesRequest, ctx: HandlerContext): Promise<unknown>;
  getPublicValues(req: GetPublicValuesRequest, ctx: HandlerContext): Promise<unknown>;
}

export const route = (over: Partial<HostRoute> = {}) =>
  ({
    handle: 'user.github',
    prefixes: [],
    agents: [],
    unscopedDefault: false,
    respectExistingAuth: false,
    askEachTime: false,
    ...over,
  }) as HostRoute;
/** The Vault (snake_case) shape of {@link route}'s defaults. */
export const stored = (over: object = {}) => ({
  handle: 'user.github',
  prefixes: [],
  agents: [],
  unscoped_default: false,
  respect_existing_auth: false,
  ask_each_time: false,
  ...over,
});
export const logsOf = (logger: {
  info: { mock: { calls: unknown[] } };
  warn: { mock: { calls: unknown[] } };
}) => JSON.stringify([logger.info.mock.calls, logger.warn.mock.calls]);

/** The header names a scheme-header secret may never set (case-insensitive), plus a proxy-* name. */
export const BLOCKED_HEADERS = [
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
export const mixedCase = (name: string): string =>
  [...name].map((c, i) => (i % 2 ? c.toUpperCase() : c)).join('');

export const credPath = (name: string): string => `users/${UID}/creds/user.${name}`;
export const hostPath = (host: string): string => `users/${UID}/hosts/${host}`;

type FakeVault = {
  kv: Map<string, unknown>;
  fetchFn: Mock<(url: string, init: RequestInit) => Promise<Response>>;
};
type Setup = FakeVault & {
  logger: { info: Mock; warn: Mock };
  impl: Impl;
};

/** In-memory Vault KV v2 behind a fetch double. */
function fakeVault(onCall?: (url: string, init: RequestInit) => void): FakeVault {
  const kv = new Map<string, unknown>();
  const versions = new Map<string, number>();
  const fetchFn = vi.fn(async (url: string, init: RequestInit) => {
    onCall?.(url, init);
    // Like fetch: a call whose signal has fired does not reach Vault.
    if (init.signal?.aborted) throw new DOMException('aborted', 'AbortError');
    const [, kind, path] = /\/v1\/secret\/(data|metadata)\/(.*)$/.exec(url) ?? [];
    const version = versions.get(path) ?? 0;
    if (init.method === 'POST') {
      const body = JSON.parse(init.body as string) as { data: unknown; options?: { cas: number } };
      if (body.options !== undefined && body.options.cas !== version) {
        return new Response(JSON.stringify({ errors: ['check-and-set'] }), { status: 400 });
      }
      kv.set(path, body.data);
      versions.set(path, version + 1);
    } else if (init.method === 'DELETE') kv.delete(path);
    else if (kind === 'data' && kv.has(path)) {
      return new Response(JSON.stringify({ data: { data: kv.get(path), metadata: { version } } }));
    } else return new Response(JSON.stringify({ errors: [] }), { status: 404 });
    return new Response(null, { status: 204 });
  });
  return { kv, fetchFn };
}

/** @param onCall - runs at the start of every Vault call (before it can be refused as aborted). */
export function setup(onCall?: (url: string, init: RequestInit) => void): Setup {
  const { kv, fetchFn } = fakeVault(onCall);
  const store = createCredentialStore({
    addr: 'http://vault:8200',
    token: 'tok',
    fetch: fetchFn as unknown as typeof fetch,
  });
  const logger = { info: vi.fn(), warn: vi.fn() };
  const impl = createUserSecrets({ store, logger } as unknown as GenerateDeps) as unknown as Impl;
  return { kv, fetchFn, logger, impl };
}

export const put = (over: object = {}) =>
  ({
    userId: UID,
    name: 'github',
    host: HOST,
    scheme: 'bearer',
    header: '',
    username: '',
    value: VALUE,
    injections: [] as SecretInjection[],
    routes: [route()],
    generation: 0n,
    ...over,
  }) as PutSecretRequest;
export const del = (name: string, routes: HostRoute[] = []) =>
  ({ userId: UID, name, routes, generation: 0n }) as DeleteSecretRequest;
export const putRoutes = (over: object = {}) =>
  ({ userId: UID, host: HOST, routes: [route()], generation: 0n, ...over }) as PutHostRoutesRequest;

export const getValues = (over: object = {}) =>
  ({ userId: UID, name: 'github', ...over }) as GetPublicValuesRequest;

export const MIN_SECRET_LENGTH = 8;
export const MAX_NAME_LENGTH = 128;
export const MAX_VALUE_LENGTH = 8_192;
export const PUBLIC_VALUE = 'app-42';
export const injection = (over: Partial<SecretInjection> = {}) =>
  ({
    location: 'header',
    name: 'X-Api-Key',
    value: VALUE,
    secret: true,
    ...over,
  }) as SecretInjection;
export const appId = (over: Partial<SecretInjection> = {}) =>
  injection({ name: 'X-App-Id', value: PUBLIC_VALUE, secret: false, ...over });
export const putMany = (
  injections: SecretInjection[] = [appId(), injection()],
  over: object = {},
) => put({ scheme: 'headers', value: '', injections, ...over });
/** Two valid injections with the second one overridden. */
export const withSecond = (over: Partial<SecretInjection>) => ({
  scheme: 'headers',
  value: '',
  injections: [appId(), injection(over)],
});
export const numbered = (count: number) =>
  Array.from({ length: count }, (_, i) => injection({ name: `X-Key-${i}` }));

export const INJECTION_REFUSALS: [string, object][] = [
  ['headers without injections', { scheme: 'headers', value: '' }],
  ['headers with one injection', { scheme: 'headers', injections: numbered(1) }],
  ['headers with five injections', { scheme: 'headers', injections: numbered(5) }],
  ['injection location other than header', withSecond({ location: 'query' })],
  ['injection without location', withSecond({ location: '' })],
  ['injection with empty name', withSecond({ name: '' })],
  ['injection name with space', withSecond({ name: 'X Key' })],
  ['injection name with colon', withSecond({ name: 'X-Key:' })],
  ['injection name over the limit', withSecond({ name: 'a'.repeat(MAX_NAME_LENGTH + 1) })],
  ['duplicate injection names ignoring case', withSecond({ name: 'x-app-id' })],
  ['empty secret value', withSecond({ value: '' })],
  ['empty public value', { scheme: 'headers', injections: [appId({ value: '' }), injection()] }],
  ['injection value with CR LF', withSecond({ value: `${VALUE}\r\nX-Evil: 1` })],
  ['injection value with NUL', withSecond({ value: `${VALUE}\u0000` })],
  ['injection value with DEL', withSecond({ value: `${VALUE}\u007f` })],
  ['injection value over the limit', withSecond({ value: 'a'.repeat(MAX_VALUE_LENGTH + 1) })],
  ['short secret value', withSecond({ value: 'a'.repeat(MIN_SECRET_LENGTH - 1) })],
  ['no secret injection', { scheme: 'headers', injections: [appId(), appId({ name: 'X-Other' })] }],
  ['headers with username', { ...withSecond({}), username: 'alice' }],
  ...['bearer', 'basic', 'header'].map((scheme): [string, object] => [
    `${scheme} with injections`,
    {
      scheme,
      header: scheme === 'header' ? 'X-Api-Key' : '',
      username: scheme === 'basic' ? 'alice' : '',
      injections: numbered(2),
    },
  ]),
];

export const codeOf = async (p: Promise<unknown>): Promise<Code> =>
  ConnectError.from(await p.catch((e: unknown) => e)).code;

export const ROUTE_REFUSALS: [string, object][] = [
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
  [
    'two default routes for the same agent',
    {
      routes: [
        route({ agents: [AGENT] }),
        route({ handle: 'user.other', agents: [AGENT, AGENT_2] }),
      ],
    },
  ],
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
      routes: [
        route({ prefixes: ['/a'], unscopedDefault: true, agents: [AGENT] }),
        route({ handle: 'user.other', agents: [AGENT] }),
      ],
    },
  ],
];
