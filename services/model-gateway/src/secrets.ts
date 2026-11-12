import { Code, ConnectError } from '@connectrpc/connect';
import type { HandlerContext, ServiceImpl } from '@connectrpc/connect';
import type { UserSecrets } from '@magnet/guard-proto';
import { invalidArgument, requireCaller } from '@magnet/service-kit';
import { MODEL_GATEWAY_CALLERS } from './callers.js';
import { isUserId } from './deps.js';
import type { GenerateDeps } from './deps.js';
import type { UserSecretStore } from './vault.js';

type Impl = ServiceImpl<typeof UserSecrets>;

const NAME_RE = /^[a-z0-9-]{1,40}$/;
const HOST_LABEL_RE = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;
const HEADER_TOKEN_RE = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
// eslint-disable-next-line no-control-regex -- rejecting control characters is the point
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/;
const ALL_DIGITS_RE = /^[0-9]+$/;
// Must match the egress proxy handle segment limit (MAX_SEGMENT_LEN in services/egress-proxy/src/credentials.rs):
// a longer host is stored but can never be injected.
const MAX_HOST_LENGTH = 128;
const MAX_VALUE_LENGTH = 8_192;
const FORBIDDEN_HEADERS = ['host', 'cookie'];
const FORBIDDEN_HEADER_PREFIX = 'proxy-';
const SCHEMES = ['bearer', 'basic', 'header'] as const;
type Scheme = (typeof SCHEMES)[number];

/** The handle under which a user secret's credential is stored. */
const handleOf = (name: string): string => `user.${name}`;

function checkName(name: string): void {
  if (!NAME_RE.test(name)) throw invalidArgument('name must match [a-z0-9-]{1,40}');
}

/** A lowercase DNS name: no port, wildcard or IP address (an IPv4 literal has a numeric last label). */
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

interface PutReq {
  userId: string;
  name: string;
  host: string;
  scheme: string;
  header: string;
  username: string;
  value: string;
}

/** Validate every field that is not the value, and require header/username only for their scheme. */
function checkPut(req: PutReq): Scheme {
  if (!isUserId(req.userId)) throw invalidArgument('user_id must be a ULID');
  checkName(req.name);
  checkHost(req.host);
  const scheme = checkScheme(req.scheme);
  if (scheme === 'header') checkHeader(req.header);
  else if (req.header !== '') throw invalidArgument('header is only valid for scheme header');
  if (scheme === 'basic' && (req.username === '' || req.username.includes(':'))) {
    throw invalidArgument('username is required for scheme basic and must not contain a colon');
  }
  if (scheme !== 'basic' && req.username !== '')
    throw invalidArgument('username is only valid for scheme basic');
  if (req.value === '' || req.value.length > MAX_VALUE_LENGTH || CONTROL_CHARS_RE.test(req.value)) {
    throw invalidArgument('value is empty, too long or contains control characters');
  }
  return scheme;
}

/** Pre-format the header and value for verbatim injection by the egress proxy. */
function format(scheme: Scheme, req: PutReq): Record<string, string> {
  if (scheme === 'bearer') return { header: 'Authorization', value: `Bearer ${req.value}` };
  if (scheme === 'header') return { header: req.header, value: req.value };
  const basic = Buffer.from(`${req.username}:${req.value}`).toString('base64');
  return { header: 'Authorization', value: `Basic ${basic}` };
}

/** Run a Vault-touching step; any non-Connect failure becomes Unavailable with a fixed message. */
async function vaultCall<T>(deps: GenerateDeps, userId: string, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (err) {
    if (err instanceof ConnectError) throw err;
    deps.logger.warn({ userId }, 'user secret vault call failed');
    throw new ConnectError('vault unavailable', Code.Unavailable);
  }
}

/** The deps' store as a user-secret store; a store without the methods cannot serve these RPCs. */
function secretStore({ store }: GenerateDeps): UserSecretStore {
  const { getHostHandle, putUserSecret, deleteUserSecret } = store;
  if (!getHostHandle || !putUserSecret || !deleteUserSecret) {
    throw new ConnectError('user secrets unavailable', Code.Unimplemented);
  }
  return {
    getHostHandle: getHostHandle.bind(store),
    putUserSecret: putUserSecret.bind(store),
    deleteUserSecret: deleteUserSecret.bind(store),
  };
}

async function putSecret(deps: GenerateDeps, req: PutReq) {
  const scheme = checkPut(req);
  const handle = handleOf(req.name);
  const store = secretStore(deps);
  await vaultCall(deps, req.userId, async () => {
    const owner = await store.getHostHandle(req.userId, req.host);
    if (owner !== undefined && owner !== handle) {
      throw new ConnectError('a secret already exists for this host', Code.AlreadyExists);
    }
    await store.putUserSecret(req.userId, handle, req.host, format(scheme, req));
  });
  deps.logger.info({ userId: req.userId, handle, host: req.host, scheme }, 'user secret stored');
  return {};
}

async function deleteSecret(deps: GenerateDeps, req: { userId: string; name: string }) {
  if (!isUserId(req.userId)) throw invalidArgument('user_id must be a ULID');
  checkName(req.name);
  const handle = handleOf(req.name);
  await vaultCall(deps, req.userId, () => secretStore(deps).deleteUserSecret(req.userId, handle));
  deps.logger.info({ userId: req.userId, handle }, 'user secret deleted');
  return {};
}

/**
 * Build the UserSecrets service: PutSecret and DeleteSecret, callable by platform-api only
 * (`MODEL_GATEWAY_CALLERS.userSecrets`, checked before validation or any Vault access). The
 * secret value is never logged, returned or placed in an error.
 * @param deps - store and logger (and optional caller override).
 * @returns the service implementation.
 */
export function createUserSecrets(deps: GenerateDeps): Impl {
  const allowed = { ...MODEL_GATEWAY_CALLERS, ...deps.callers }.userSecrets;
  return {
    putSecret: async (req, ctx: HandlerContext) => {
      requireCaller(ctx, allowed);
      return putSecret(deps, req);
    },
    deleteSecret: async (req, ctx: HandlerContext) => {
      requireCaller(ctx, allowed);
      return deleteSecret(deps, req);
    },
  };
}
