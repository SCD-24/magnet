import { createHash, randomBytes } from 'node:crypto';
import { Code, ConnectError } from '@connectrpc/connect';
import type { Credential, CredentialStore } from './vault.js';

/** How long a started OAuth flow stays valid. */
export const PENDING_TTL_MS = 600_000;
const RANDOM_BYTES = 32;
const MS_PER_SECOND = 1_000;
const HTTP_OK_MIN = 200;
const HTTP_OK_MAX = 299;
const HTTP_TOO_MANY = 429;
const HTTP_SERVER_ERROR = 500;
const OPENAI_AUTH_CLAIM = 'https://api.openai.com/auth';
const SCOPES: Record<string, string> = {
  anthropic: 'org:create_api_key user:profile user:inference',
  openai: 'openid profile email offline_access',
};

/** OAuth settings for one provider. */
interface ProviderOAuth {
  clientId: string;
  authorizeUrl: string;
  tokenUrl: string;
  redirectUri: string;
}

/** The slice of gateway config used for subscription OAuth. */
export interface OAuthConfig {
  CLAUDE_SUBSCRIPTION_AVAILABLE: boolean;
  ANTHROPIC_OAUTH_CLIENT_ID: string;
  ANTHROPIC_OAUTH_AUTHORIZE_URL: string;
  ANTHROPIC_OAUTH_TOKEN_URL: string;
  ANTHROPIC_OAUTH_REDIRECT_URI: string;
  OPENAI_OAUTH_CLIENT_ID: string;
  OPENAI_OAUTH_AUTHORIZE_URL: string;
  OPENAI_OAUTH_TOKEN_URL: string;
  OPENAI_OAUTH_REDIRECT_URI: string;
}

/** Options for {@link createSubscriptionOAuth}. */
export interface SubscriptionOAuthOptions {
  store: CredentialStore;
  config: OAuthConfig;
  fetch?: typeof fetch;
  now?: () => number;
  random?: (bytes: number) => Buffer;
}

/** Subscription OAuth (PKCE) flows. Never logs tokens, codes or verifiers. */
export interface SubscriptionOAuth {
  start(userId: string, provider: string): Promise<string>;
  complete(userId: string, provider: string, code: string): Promise<Credential>;
  refresh(userId: string, provider: string): Promise<Credential>;
}

type Subscription = Extract<Credential, { kind: 'subscription' }>;

interface TokenResponse {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  id_token?: string;
  account?: { email_address?: string };
}

const b64url = (buf: Buffer): string => buf.toString('base64url');
const fail = (code: Code, msg: string): ConnectError => new ConnectError(msg, code);

function providerConfig(cfg: OAuthConfig, provider: string): ProviderOAuth {
  if (provider === 'anthropic') {
    return {
      clientId: cfg.ANTHROPIC_OAUTH_CLIENT_ID,
      authorizeUrl: cfg.ANTHROPIC_OAUTH_AUTHORIZE_URL,
      tokenUrl: cfg.ANTHROPIC_OAUTH_TOKEN_URL,
      redirectUri: cfg.ANTHROPIC_OAUTH_REDIRECT_URI,
    };
  }
  if (provider === 'openai') {
    return {
      clientId: cfg.OPENAI_OAUTH_CLIENT_ID,
      authorizeUrl: cfg.OPENAI_OAUTH_AUTHORIZE_URL,
      tokenUrl: cfg.OPENAI_OAUTH_TOKEN_URL,
      redirectUri: cfg.OPENAI_OAUTH_REDIRECT_URI,
    };
  }
  throw fail(Code.InvalidArgument, 'provider does not support subscription login');
}

function enabledConfig(cfg: OAuthConfig, provider: string): ProviderOAuth {
  const pc = providerConfig(cfg, provider);
  const flagOff = provider === 'anthropic' && !cfg.CLAUDE_SUBSCRIPTION_AVAILABLE;
  if (pc.clientId === '' || flagOff)
    throw fail(Code.FailedPrecondition, 'subscription_unavailable');
  return pc;
}

/**
 * Providers whose subscription sign-in is available: a non-empty OAuth client id, and for
 * anthropic also `CLAUDE_SUBSCRIPTION_AVAILABLE`.
 * @param cfg - the OAuth slice of gateway config.
 * @returns the available provider names.
 */
export function subscriptionProviderNames(cfg: OAuthConfig): Array<'anthropic' | 'openai'> {
  const out: Array<'anthropic' | 'openai'> = [];
  if (cfg.CLAUDE_SUBSCRIPTION_AVAILABLE && cfg.ANTHROPIC_OAUTH_CLIENT_ID !== '') {
    out.push('anthropic');
  }
  if (cfg.OPENAI_OAUTH_CLIENT_ID !== '') out.push('openai');
  return out;
}

function authorizeUrl(pc: ProviderOAuth, provider: string, state: string, challenge: string) {
  const url = new URL(pc.authorizeUrl);
  const params: Record<string, string> = {
    client_id: pc.clientId,
    response_type: 'code',
    redirect_uri: pc.redirectUri,
    scope: SCOPES[provider] ?? '',
    code_challenge: challenge,
    code_challenge_method: 'S256',
    state,
  };
  if (provider === 'anthropic') params.code = 'true';
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  return url.toString();
}

/** Extract `{code, state}` from the pasted value (see provider formats). */
function parseCode(provider: string, raw: string): { code: string; state?: string } {
  const text = raw.trim();
  if (provider === 'anthropic') {
    const [code, state] = text.split('#');
    if (!code || !state) throw fail(Code.InvalidArgument, 'invalid_code');
    return { code, state };
  }
  if (!/^https?:\/\//.test(text)) return { code: text };
  const q = new URL(text).searchParams;
  const code = q.get('code');
  if (!code) throw fail(Code.InvalidArgument, 'invalid_code');
  const state = q.get('state');
  return state === null ? { code } : { code, state };
}

function jwtClaims(idToken: string | undefined): Record<string, unknown> {
  const part = idToken?.split('.')[1];
  if (part === undefined) return {};
  try {
    return JSON.parse(Buffer.from(part, 'base64url').toString('utf8')) as Record<string, unknown>;
  } catch {
    return {};
  }
}

function openaiIdentity(idToken: string | undefined): { accountId?: string; email?: string } {
  const claims = jwtClaims(idToken);
  const auth = claims[OPENAI_AUTH_CLAIM] as { chatgpt_account_id?: unknown } | undefined;
  const id = auth?.chatgpt_account_id ?? claims.chatgpt_account_id;
  const out: { accountId?: string; email?: string } = {};
  if (typeof id === 'string' && id !== '') out.accountId = id;
  if (typeof claims.email === 'string') out.email = claims.email;
  return out;
}

/** POST the token request. No answer (a refused redirect, a network failure) is `provider_unavailable`, like a 5xx. */
async function sendToken(
  doFetch: typeof fetch,
  provider: string,
  pc: ProviderOAuth,
  fields: Record<string, string>,
): Promise<Response> {
  const body = { ...fields, client_id: pc.clientId };
  const json = provider === 'anthropic';
  try {
    return await doFetch(pc.tokenUrl, {
      method: 'POST',
      headers: {
        'Content-Type': json ? 'application/json' : 'application/x-www-form-urlencoded',
        Accept: 'application/json',
      },
      body: json ? JSON.stringify(body) : new URLSearchParams(body).toString(),
      // The body carries the authorization code or refresh token (307/308 would resend it): refuse.
      redirect: 'error',
    });
  } catch {
    // Never the raw fetch error: it names the host and is not a categorised failure.
    throw fail(Code.Unavailable, 'provider_unavailable');
  }
}

async function postToken(
  doFetch: typeof fetch,
  provider: string,
  pc: ProviderOAuth,
  fields: Record<string, string>,
): Promise<TokenResponse | undefined> {
  const res = await sendToken(doFetch, provider, pc, fields);
  if (res.status === HTTP_TOO_MANY || res.status >= HTTP_SERVER_ERROR) {
    throw fail(Code.Unavailable, 'provider_unavailable');
  }
  if (res.status < HTTP_OK_MIN || res.status > HTTP_OK_MAX) return undefined;
  const parsed = (await res.json().catch(() => undefined)) as TokenResponse | undefined;
  return typeof parsed?.access_token === 'string' ? parsed : undefined;
}

function toSubscription(
  provider: string,
  tok: TokenResponse,
  at: number,
  prev?: Subscription,
): Subscription {
  const id = provider === 'openai' ? openaiIdentity(tok.id_token) : {};
  const email = provider === 'openai' ? id.email : tok.account?.email_address;
  const cred: Subscription = {
    kind: 'subscription',
    accessToken: tok.access_token ?? '',
    refreshToken: tok.refresh_token ?? prev?.refreshToken ?? '',
    expiresAt: at + (tok.expires_in ?? 0) * MS_PER_SECOND,
    label: email ?? prev?.label ?? '',
    connectedAt: prev?.connectedAt ?? at,
    status: 'active',
  };
  const accountId = (id as { accountId?: string }).accountId ?? prev?.accountId;
  if (accountId !== undefined) cred.accountId = accountId;
  return cred;
}

interface Ctx {
  store: CredentialStore;
  config: OAuthConfig;
  doFetch: typeof fetch;
  now: () => number;
  random: (bytes: number) => Buffer;
}

async function startFlow(ctx: Ctx, userId: string, provider: string): Promise<string> {
  const pc = enabledConfig(ctx.config, provider);
  const verifier = b64url(ctx.random(RANDOM_BYTES));
  const state = b64url(ctx.random(RANDOM_BYTES));
  const challenge = b64url(createHash('sha256').update(verifier).digest());
  const expiresAt = ctx.now() + PENDING_TTL_MS;
  await ctx.store.putPending(userId, provider, { verifier, state, expiresAt });
  return authorizeUrl(pc, provider, state, challenge);
}

async function pendingFor(ctx: Ctx, userId: string, provider: string, state?: string) {
  const flow = await ctx.store.getPending(userId, provider);
  if (flow === undefined || flow.expiresAt <= ctx.now()) {
    if (flow !== undefined) await ctx.store.deletePending(userId, provider);
    throw fail(Code.FailedPrecondition, 'link_expired');
  }
  if (state !== undefined && state !== flow.state) {
    throw fail(Code.InvalidArgument, 'invalid_code');
  }
  return flow;
}

async function completeFlow(
  ctx: Ctx,
  userId: string,
  provider: string,
  rawCode: string,
): Promise<Credential> {
  const pc = enabledConfig(ctx.config, provider);
  const { code, state } = parseCode(provider, rawCode);
  const flow = await pendingFor(ctx, userId, provider, state);
  const fields = {
    grant_type: 'authorization_code',
    code,
    redirect_uri: pc.redirectUri,
    code_verifier: flow.verifier,
    ...(provider === 'anthropic' ? { state: flow.state } : {}),
  };
  const tok = await postToken(ctx.doFetch, provider, pc, fields);
  if (tok === undefined) throw fail(Code.InvalidArgument, 'invalid_code');
  const cred = toSubscription(provider, tok, ctx.now());
  await ctx.store.put(userId, provider, cred);
  await ctx.store.deletePending(userId, provider);
  return cred;
}

async function exchangeRefresh(
  ctx: Ctx,
  provider: string,
  pc: ProviderOAuth,
  cur: Subscription,
): Promise<TokenResponse | undefined> {
  const fields = { grant_type: 'refresh_token', refresh_token: cur.refreshToken };
  try {
    return await postToken(ctx.doFetch, provider, pc, fields);
  } catch {
    throw fail(Code.Unavailable, 'provider_refresh_unavailable');
  }
}

/** The stored subscription part, whatever the connection's auth mode. */
async function storedSubscription(ctx: Ctx, userId: string, provider: string) {
  return (await ctx.store.getConnection(userId, provider))?.subscription;
}

/**
 * Re-read the stored subscription bypassing the cache. Returns undefined when it is still the
 * one this refresh used; otherwise the active replacement, or throws when none is usable.
 */
async function supersededBy(
  ctx: Ctx,
  userId: string,
  provider: string,
  cur: Subscription,
): Promise<Credential | undefined> {
  ctx.store.invalidate(userId, provider);
  const latest = await storedSubscription(ctx, userId, provider);
  if (latest?.refreshToken === cur.refreshToken) return undefined;
  if (latest?.status === 'active') return latest;
  throw fail(Code.FailedPrecondition, 'provider_not_connected');
}

async function refreshFlow(ctx: Ctx, userId: string, provider: string): Promise<Credential> {
  const pc = enabledConfig(ctx.config, provider);
  const cur = await storedSubscription(ctx, userId, provider);
  if (cur === undefined) throw fail(Code.FailedPrecondition, 'provider_needs_reauth');
  const tok = await exchangeRefresh(ctx, provider, pc, cur);
  const newer = await supersededBy(ctx, userId, provider, cur);
  if (newer !== undefined) return newer;
  if (tok === undefined) {
    await ctx.store.markNeedsReauth(userId, provider, cur.accessToken);
    throw fail(Code.FailedPrecondition, 'provider_needs_reauth');
  }
  const next = toSubscription(provider, tok, ctx.now(), cur);
  await ctx.store.put(userId, provider, next);
  return next;
}

/**
 * Mark the stored subscription needs_reauth after the provider rejected its token right after a
 * successful refresh (a revoked token). The store checks the token inside its atomic update and
 * leaves a subscription alone that no longer holds the rejected token (a newer sign-in).
 * @param store - the credential store.
 * @param userId - owner (validated ULID).
 * @param provider - the provider.
 * @param rejected - the subscription whose token the provider rejected.
 */
export async function markNeedsReauth(
  store: CredentialStore,
  userId: string,
  provider: string,
  rejected: Subscription,
): Promise<void> {
  await store.markNeedsReauth(userId, provider, rejected.accessToken);
}

/**
 * Create the subscription OAuth service.
 * @param opts - credential store, OAuth config and optional fetch/clock/random.
 * @returns start / complete / refresh operations.
 */
export function createSubscriptionOAuth(opts: SubscriptionOAuthOptions): SubscriptionOAuth {
  const ctx: Ctx = {
    store: opts.store,
    config: opts.config,
    doFetch: opts.fetch ?? fetch,
    now: opts.now ?? Date.now,
    random: opts.random ?? randomBytes,
  };
  const inflight = new Map<string, Promise<Credential>>();
  return {
    start: (userId, provider) => startFlow(ctx, userId, provider),
    complete: (userId, provider, code) => completeFlow(ctx, userId, provider, code),
    refresh(userId, provider) {
      const key = `${userId}/${provider}`;
      const existing = inflight.get(key);
      if (existing !== undefined) return existing;
      const p = refreshFlow(ctx, userId, provider).finally(() => inflight.delete(key));
      inflight.set(key, p);
      return p;
    },
  };
}
