import { SECRET_MAX_PATH_PREFIXES, normalizePrefix, routingConflict } from '@magnet/api-contract';
import type { RoutingFields } from '@magnet/api-contract';
import { Code, ConnectError } from '@connectrpc/connect';
import type { HandlerContext, ServiceImpl } from '@connectrpc/connect';
import type {
  HostRoute as ProtoRoute,
  SecretInjection as ProtoInjection,
  UserSecrets,
} from '@magnet/guard-proto';
import { invalidArgument, requireCaller } from '@magnet/service-kit';
import { MODEL_GATEWAY_CALLERS } from './callers.js';
import { isUlid, isUserId } from './deps.js';
import type { GenerateDeps } from './deps.js';
import type { HostRoute, UserSecretStore } from './vault.js';
import { StaleHostWriteError } from './vault-hosts.js';
import type { InjectionEntry, UserSecretRecord, WriteGuard } from './vault-hosts.js';

type Impl = ServiceImpl<typeof UserSecrets>;

const NAME_RE = /^[a-z0-9-]{1,40}$/;
const HOST_LABEL_RE = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;
const HEADER_TOKEN_RE = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
// eslint-disable-next-line no-control-regex -- rejecting control characters is the point
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/;
const ALL_DIGITS_RE = /^[0-9]+$/;
const MAX_HOST_LENGTH = 128;
const MAX_VALUE_LENGTH = 8_192;
const MIN_INJECTIONS = 2;
const MAX_INJECTIONS = 4;
const MAX_HEADER_NAME_LENGTH = 128;
const MIN_SECRET_VALUE_LENGTH = 8;
const FORBIDDEN_HEADERS = [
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
];
const FORBIDDEN_HEADER_PREFIX = 'proxy-';
const SCHEMES = ['bearer', 'basic', 'header', 'headers'] as const;
type Scheme = (typeof SCHEMES)[number];

const HANDLE_PREFIX = 'user.';
const handleOf = (name: string): string => `${HANDLE_PREFIX}${name}`;

function checkName(name: string): void {
  if (!NAME_RE.test(name)) throw invalidArgument('name must match [a-z0-9-]{1,40}');
}

function checkHost(host: string): void {
  const labels = host.split('.');
  const dns =
    host.length <= MAX_HOST_LENGTH &&
    labels.every((l) => HOST_LABEL_RE.test(l)) &&
    !ALL_DIGITS_RE.test(labels[labels.length - 1] ?? '');
  if (!dns) throw invalidArgument('host must be a lowercase DNS name');
}

function checkHeader(header: string): void {
  const lower = header.toLowerCase();
  const forbidden = FORBIDDEN_HEADERS.includes(lower) || lower.startsWith(FORBIDDEN_HEADER_PREFIX);
  if (!HEADER_TOKEN_RE.test(header) || forbidden) throw invalidArgument('header is not allowed');
}

function checkScheme(scheme: string): Scheme {
  if (!(SCHEMES as readonly string[]).includes(scheme)) throw invalidArgument('unknown scheme');
  return scheme as Scheme;
}

function checkPrefix(prefix: string, host: string): void {
  const result = normalizePrefix(prefix, host);
  if (!result.ok || result.prefix !== prefix)
    throw invalidArgument('route prefix is not canonical');
}

function checkRoute(route: ProtoRoute, host: string): HostRoute {
  if (!route.handle.startsWith(HANDLE_PREFIX)) throw invalidArgument('route handle is invalid');
  checkName(route.handle.slice(HANDLE_PREFIX.length));
  if (route.prefixes.length > SECRET_MAX_PATH_PREFIXES) throw invalidArgument('too many prefixes');
  for (const prefix of route.prefixes) checkPrefix(prefix, host);
  if (!route.agents.every(isUlid)) throw invalidArgument('agent ids must be ULIDs');
  return {
    handle: route.handle,
    prefixes: [...route.prefixes],
    agents: [...route.agents],
    unscoped_default: route.unscopedDefault,
    respect_existing_auth: route.respectExistingAuth,
    ask_each_time: route.askEachTime,
  };
}

const fieldsOf = (r: HostRoute): RoutingFields => ({
  pathPrefixes: r.prefixes,
  agentIds: r.agents,
  unscopedDefault: r.unscoped_default,
});

function checkRoutes(routes: readonly ProtoRoute[], host: string): HostRoute[] {
  const checked = routes.map((r) => checkRoute(r, host));
  const clash = checked.some((a, i) =>
    checked.slice(i + 1).some((b) => routingConflict(fieldsOf(a), fieldsOf(b))),
  );
  if (clash) throw invalidArgument('routes conflict: same prefix or default for the same agents');
  return checked;
}

const NO_HOST = '';

interface PutReq {
  userId: string;
  name: string;
  host: string;
  scheme: string;
  header: string;
  username: string;
  value: string;
  injections: readonly ProtoInjection[];
  routes: readonly ProtoRoute[];
}

function checkValue(value: string): void {
  if (value === '' || value.length > MAX_VALUE_LENGTH || CONTROL_CHARS_RE.test(value)) {
    throw invalidArgument('value is empty, too long or contains control characters');
  }
}

function checkInjection(injection: ProtoInjection): void {
  const { location, name, value, secret } = injection;
  if (location !== 'header') throw invalidArgument('injection location must be header');
  if (name.length > MAX_HEADER_NAME_LENGTH) throw invalidArgument('header is not allowed');
  checkHeader(name);
  checkValue(value);
  if (secret && value.length < MIN_SECRET_VALUE_LENGTH) {
    throw invalidArgument(`a secret value needs at least ${MIN_SECRET_VALUE_LENGTH} characters`);
  }
}

function checkInjections(injections: readonly ProtoInjection[]): void {
  if (injections.length < MIN_INJECTIONS || injections.length > MAX_INJECTIONS) {
    throw invalidArgument(`scheme headers takes ${MIN_INJECTIONS}-${MAX_INJECTIONS} injections`);
  }
  injections.forEach(checkInjection);
  if (new Set(injections.map((i) => i.name.toLowerCase())).size !== injections.length) {
    throw invalidArgument('injection names must be distinct, ignoring case');
  }
  if (!injections.some((i) => i.secret)) {
    throw invalidArgument('at least one injection must be secret');
  }
}

function checkValues(scheme: Scheme, req: PutReq): void {
  if (scheme === 'headers') return checkInjections(req.injections);
  if (req.injections.length > 0)
    throw invalidArgument('injections are only valid for scheme headers');
  checkValue(req.value);
}

function checkPut(req: PutReq): { scheme: Scheme; routes: HostRoute[] } {
  if (!isUserId(req.userId)) throw invalidArgument('user_id must be a ULID');
  checkName(req.name);
  checkHost(req.host);
  const scheme = checkScheme(req.scheme);
  const routes = checkRoutes(req.routes, req.host);
  if (scheme === 'header') checkHeader(req.header);
  else if (scheme !== 'headers' && req.header !== '')
    throw invalidArgument('header is only valid for scheme header');
  if (scheme === 'basic' && (req.username === '' || req.username.includes(':'))) {
    throw invalidArgument('username is required for scheme basic and must not contain a colon');
  }
  if (scheme !== 'basic' && req.username !== '')
    throw invalidArgument('username is only valid for scheme basic');
  checkValues(scheme, req);
  return { scheme, routes };
}

const entryOf = ({ name, value, secret }: ProtoInjection): InjectionEntry => ({
  in: 'header',
  name,
  value,
  secret,
});

function format(scheme: Scheme, req: PutReq): UserSecretRecord {
  if (scheme === 'headers') return { injections: req.injections.map(entryOf) };
  if (scheme === 'bearer') return { header: 'Authorization', value: `Bearer ${req.value}` };
  if (scheme === 'header') return { header: req.header, value: req.value };
  const basic = Buffer.from(`${req.username}:${req.value}`).toString('base64');
  return { header: 'Authorization', value: `Basic ${basic}` };
}

export const VAULT_WRITE_BUDGET_MS = 8_000;

function budgetSignal(caller: AbortSignal | undefined): AbortSignal {
  const budget = AbortSignal.timeout(VAULT_WRITE_BUDGET_MS);
  return caller === undefined ? budget : AbortSignal.any([budget, caller]);
}

function guardOf(req: { generation: bigint }, ctx: HandlerContext): WriteGuard {
  if (req.generation > BigInt(Number.MAX_SAFE_INTEGER))
    throw invalidArgument('generation is too large');
  return { generation: Number(req.generation), signal: budgetSignal(ctx.signal) };
}

async function vaultCall<T>(
  deps: GenerateDeps,
  userId: string,
  run: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  try {
    return await run();
  } catch (err) {
    if (err instanceof ConnectError) throw err;
    if (err instanceof StaleHostWriteError) {
      throw new ConnectError('a newer write exists for this host', Code.Aborted);
    }
    if (signal?.aborted === true) {
      deps.logger.warn({ userId }, 'user secret vault write ran out of time');
      throw new ConnectError('vault write timed out', Code.DeadlineExceeded);
    }
    deps.logger.warn({ userId }, 'user secret vault call failed');
    throw new ConnectError('vault unavailable', Code.Unavailable);
  }
}

function secretStore({ store }: GenerateDeps): UserSecretStore {
  const { getHostHandle, putUserSecret, deleteUserSecret, putHostRoutes, getPublicValues } = store;
  const missing = !getHostHandle || !putUserSecret || !deleteUserSecret;
  if (missing || !putHostRoutes || !getPublicValues) {
    throw new ConnectError('user secrets unavailable', Code.Unimplemented);
  }
  return {
    getHostHandle: getHostHandle.bind(store),
    putUserSecret: putUserSecret.bind(store),
    deleteUserSecret: deleteUserSecret.bind(store),
    putHostRoutes: putHostRoutes.bind(store),
    getPublicValues: getPublicValues.bind(store),
  };
}

async function putSecret(deps: GenerateDeps, req: PutReq, guard: WriteGuard) {
  const { scheme, routes } = checkPut(req);
  const handle = handleOf(req.name);
  const store = secretStore(deps);
  await vaultCall(
    deps,
    req.userId,
    () => store.putUserSecret(req.userId, handle, req.host, format(scheme, req), routes, guard),
    guard.signal,
  );
  deps.logger.info({ userId: req.userId, handle, host: req.host, scheme }, 'user secret stored');
  return {};
}

async function deleteSecret(
  deps: GenerateDeps,
  req: { userId: string; name: string; routes: readonly ProtoRoute[] },
  guard: WriteGuard,
) {
  if (!isUserId(req.userId)) throw invalidArgument('user_id must be a ULID');
  checkName(req.name);
  const routes = checkRoutes(req.routes, NO_HOST);
  const handle = handleOf(req.name);
  await vaultCall(
    deps,
    req.userId,
    () => secretStore(deps).deleteUserSecret(req.userId, handle, routes, guard),
    guard.signal,
  );
  deps.logger.info({ userId: req.userId, handle }, 'user secret deleted');
  return {};
}

async function putHostRoutes(
  deps: GenerateDeps,
  req: { userId: string; host: string; routes: readonly ProtoRoute[] },
  guard: WriteGuard,
) {
  if (!isUserId(req.userId)) throw invalidArgument('user_id must be a ULID');
  checkHost(req.host);
  const routes = checkRoutes(req.routes, req.host);
  await vaultCall(
    deps,
    req.userId,
    () => secretStore(deps).putHostRoutes(req.userId, req.host, routes, guard),
    guard.signal,
  );
  deps.logger.info({ userId: req.userId, host: req.host }, 'host routes stored');
  return {};
}

async function getPublicValues(deps: GenerateDeps, req: { userId: string; name: string }) {
  if (!isUserId(req.userId)) throw invalidArgument('user_id must be a ULID');
  checkName(req.name);
  const values = await vaultCall(deps, req.userId, () =>
    secretStore(deps).getPublicValues(req.userId, handleOf(req.name)),
  );
  if (!values) throw new ConnectError('user secret not found', Code.NotFound);
  return { values };
}

export function createUserSecrets(deps: GenerateDeps): Impl {
  const allowed = { ...MODEL_GATEWAY_CALLERS, ...deps.callers }.userSecrets;
  return {
    putSecret: async (req, ctx: HandlerContext) => {
      requireCaller(ctx, allowed);
      return putSecret(deps, req, guardOf(req, ctx));
    },
    deleteSecret: async (req, ctx: HandlerContext) => {
      requireCaller(ctx, allowed);
      return deleteSecret(deps, req, guardOf(req, ctx));
    },
    putHostRoutes: async (req, ctx: HandlerContext) => {
      requireCaller(ctx, allowed);
      return putHostRoutes(deps, req, guardOf(req, ctx));
    },
    getPublicValues: async (req, ctx: HandlerContext) => {
      requireCaller(ctx, allowed);
      return getPublicValues(deps, req);
    },
  };
}
