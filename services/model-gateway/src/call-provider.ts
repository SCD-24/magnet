import { Code, ConnectError } from '@connectrpc/connect';
import type { ModelRef } from './config.js';
import {
  freshCredential,
  isSubscriptionAvailable,
  reauthMarker,
  selectCredential,
} from './connected.js';
import { adapterFor } from './deps.js';
import type { GenerateDeps } from './deps.js';
import type {
  ProviderAdapter,
  ProviderAuth,
  ProviderReply,
  ProviderRequest,
} from './providers/types.js';
import { markNeedsReauth } from './subscription-oauth.js';
import type { Credential } from './vault.js';

/** Retries after the first attempt on 429/5xx. */
export const MAX_RETRIES = 2;
/** First backoff delay; doubles per retry. */
export const BACKOFF_BASE_MS = 500;
export { REFRESH_SKEW_MS } from './connected.js';

const BACKOFF_FACTOR = 2;
const HTTP_UNAUTHORIZED = 401;
const HTTP_FORBIDDEN = 403;
const HTTP_RATE_LIMITED = 429;
const HTTP_SERVER_ERROR_MIN = 500;

function statusOf(err: unknown): number | undefined {
  const status = (err as { status?: unknown } | null)?.status;
  return typeof status === 'number' ? status : undefined;
}

function isRetryable(status: number | undefined): boolean {
  if (status === undefined) return false;
  return status === HTTP_RATE_LIMITED || status >= HTTP_SERVER_ERROR_MIN;
}

/** Fixed message for a rejected credential: never carries key material or provider detail. */
const UNAUTHENTICATED_MESSAGE = 'model provider rejected the credential';

function toConnectError(status: number | undefined): ConnectError {
  if (status === HTTP_UNAUTHORIZED || status === HTTP_FORBIDDEN) {
    return new ConnectError(UNAUTHENTICATED_MESSAGE, Code.Unauthenticated);
  }
  if (status === HTTP_RATE_LIMITED) {
    return new ConnectError('model provider rate limited', Code.ResourceExhausted);
  }
  return new ConnectError('model provider unavailable', Code.Unavailable);
}

/**
 * True for an outage-style failure (Unavailable) that another provider could plausibly serve:
 * not a rejected credential (Unauthenticated), rate limit, bad request or permission error.
 * @param err - the error thrown by callProvider.
 * @returns whether the gateway may fail over to the next provider.
 */
export function isFailoverEligible(err: unknown): boolean {
  return err instanceof ConnectError && err.code === Code.Unavailable;
}

/** Log a terminal provider failure (metadata only) and map it to a ConnectError. */
function failProvider(deps: GenerateDeps, ref: ModelRef, status: number | undefined): ConnectError {
  deps.logger.warn({ ...ref, status }, 'model provider call failed');
  return toConnectError(status);
}

function toAuth(cred: Credential): ProviderAuth {
  if (cred.kind === 'api_key') return { kind: 'api_key', apiKey: cred.apiKey };
  return {
    kind: 'oauth',
    accessToken: cred.accessToken,
    ...(cred.accountId === undefined ? {} : { accountId: cred.accountId }),
  };
}

/**
 * Load the credential the stored mode selects ({@link selectCredential}), refreshing a selected
 * subscription token that is (nearly) expired. An unselected subscription is never refreshed.
 */
async function usableCredential(
  deps: GenerateDeps,
  userId: string,
  ref: ModelRef,
): Promise<Credential> {
  const doc = await deps.store.getConnection(userId, ref.provider);
  const available = isSubscriptionAvailable(ref.provider, deps.subscriptionProviders);
  const cred = selectCredential(doc, available);
  if (cred === undefined) {
    const reauth = reauthMarker(doc, available) !== undefined;
    const reason = reauth ? 'provider_needs_reauth' : 'provider_not_connected';
    throw new ConnectError(reason, Code.FailedPrecondition);
  }
  return freshCredential(deps, userId, ref.provider, cred);
}

/** After a provider 401: drop the cached api key, or refresh the subscription token. */
async function recoverUnauthorized(
  deps: GenerateDeps,
  userId: string,
  ref: ModelRef,
  cred: Credential,
): Promise<void> {
  if (cred.kind === 'api_key') deps.store.invalidate(userId, ref.provider);
  else await deps.oauth.refresh(userId, ref.provider);
}

/** Mark a revoked subscription needs_reauth; a store failure is logged, never surfaced. */
async function markRevoked(
  deps: GenerateDeps,
  userId: string,
  ref: ModelRef,
  cred: Credential,
): Promise<void> {
  if (cred.kind !== 'subscription') return;
  try {
    await markNeedsReauth(deps.store, userId, ref.provider, cred);
  } catch (err) {
    const error = err instanceof Error ? err.name : 'unknown';
    deps.logger.warn({ ...ref, error }, 'marking needs_reauth failed');
  }
}

interface AttemptState {
  retries: number;
  reauthed: boolean;
}

interface FailureCtx {
  deps: GenerateDeps;
  userId: string;
  ref: ModelRef;
  cred: Credential | undefined;
  state: AttemptState;
}

/** Recover (401 once), back off (429/5xx) or throw; returning means "try again". */
async function handleFailure(ctx: FailureCtx, err: unknown): Promise<void> {
  const { deps, userId, ref, cred, state } = ctx;
  if (err instanceof ConnectError) throw err;
  const status = statusOf(err);
  if (status === HTTP_UNAUTHORIZED && !state.reauthed && cred !== undefined) {
    state.reauthed = true;
    await recoverUnauthorized(deps, userId, ref, cred);
  } else if (isRetryable(status) && state.retries < MAX_RETRIES) {
    await deps.sleep(BACKOFF_BASE_MS * BACKOFF_FACTOR ** state.retries);
    state.retries += 1;
  } else {
    // A 401 here follows a successful refresh: the token was revoked, so ask for a new sign-in.
    if (status === HTTP_UNAUTHORIZED && cred !== undefined) {
      await markRevoked(deps, userId, ref, cred);
    }
    throw failProvider(deps, ref, status);
  }
}

/**
 * Run `invoke` against the provider with the requesting user's own credential: refresh expired
 * subscription tokens first, recover once from a 401, then retry 429/5xx with exponential
 * backoff, mapping a terminal failure to a ConnectError. A ConnectError thrown by `invoke` is
 * rethrown as it is, never retried or remapped. Once `signal` has fired no further attempt
 * starts and its abort reason is thrown.
 * @param deps - gateway dependencies.
 * @param userId - owner of the credential (validated ULID).
 * @param ref - resolved model.
 * @param invoke - one attempt with the adapter for the selected credential and its auth.
 * @param signal - optional abort signal.
 * @returns what `invoke` returned.
 */
export async function withProviderCredential<T>(
  deps: GenerateDeps,
  userId: string,
  ref: ModelRef,
  invoke: (adapter: ProviderAdapter, auth: ProviderAuth) => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  const state: AttemptState = { retries: 0, reauthed: false };
  for (;;) {
    signal?.throwIfAborted();
    let cred: Credential | undefined;
    try {
      cred = await usableCredential(deps, userId, ref);
      return await invoke(adapterFor(deps.adapters, ref.provider, cred), toAuth(cred));
    } catch (err) {
      await handleFailure({ deps, userId, ref, cred, state }, err);
    }
  }
}

/**
 * Call the provider with the requesting user's own credential: refresh expired subscription
 * tokens first, recover once from a 401, then retry 429/5xx with exponential backoff. Once
 * `request.signal` has fired no further attempt starts and its abort reason is thrown.
 * @param deps - gateway dependencies.
 * @param userId - owner of the credential (validated ULID).
 * @param ref - resolved model.
 * @param request - neutral request.
 * @returns the provider reply.
 */
export async function callProvider(
  deps: GenerateDeps,
  userId: string,
  ref: ModelRef,
  request: ProviderRequest,
): Promise<ProviderReply> {
  const invoke = (adapter: ProviderAdapter, auth: ProviderAuth) => adapter.generate(auth, request);
  return withProviderCredential(deps, userId, ref, invoke, request.signal);
}
