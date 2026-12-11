import { Code, ConnectError } from '@connectrpc/connect';
import { CONTEXT_TOO_LONG_HEADER, UPSTREAM_STATUS_HEADER } from '@magnet/runtime-contracts';
import type { ModelRef } from './config.js';
import {
  freshCredential,
  isSubscriptionAvailable,
  reauthMarker,
  selectCredential,
} from './connected.js';
import { adapterFor } from './deps.js';
import type { GenerateDeps } from './deps.js';
import { StreamStalledError } from './providers/stream-idle.js';
import type {
  ProviderAdapter,
  ProviderAuth,
  ProviderReply,
  ProviderRequest,
} from './providers/types.js';
import { markNeedsReauth } from './subscription-oauth.js';
import type { Credential } from './vault.js';

/**
 * Retries after the first attempt on 429/5xx or a dropped connection. With the doubling backoff
 * below this waits 0.5 + 1 + 2 + 4 = 7.5 s in total, long enough to ride out a short provider
 * overload (529) before the user sees a failure.
 */
export const MAX_RETRIES = 4;
/**
 * Retries of a stream that went quiet for the idle limit (#844). Generate replies only after the
 * whole stream, so nothing reached the caller yet. Kept at one: each stall already cost the idle
 * limit (2 min by default); after it the call fails over to the next model as before.
 */
export const MAX_STALL_RETRIES = 1;
/** First backoff delay; doubles per retry. */
export const BACKOFF_BASE_MS = 500;
export { REFRESH_SKEW_MS } from './connected.js';

const BACKOFF_FACTOR = 2;
const HTTP_UNAUTHORIZED = 401;
const HTTP_FORBIDDEN = 403;
const HTTP_RATE_LIMITED = 429;
/** Statuses with which a provider refuses this very request (e.g. a prompt past the context window). */
const HTTP_BAD_REQUEST = 400;
const HTTP_PAYLOAD_TOO_LARGE = 413;
const HTTP_UNPROCESSABLE = 422;
const REJECTED_REQUEST_STATUSES: ReadonlySet<number> = new Set([
  HTTP_BAD_REQUEST,
  HTTP_PAYLOAD_TOO_LARGE,
  HTTP_UNPROCESSABLE,
]);
const HTTP_SERVER_ERROR_MIN = 500;

function statusOf(err: unknown): number | undefined {
  const status = (err as { status?: unknown } | null)?.status;
  return typeof status === 'number' ? status : undefined;
}

/** SDK error names for a request that never got an HTTP answer (reset, DNS, timeout). */
const TRANSIENT_ERROR_NAMES: ReadonlySet<string> = new Set([
  'APIConnectionError',
  'APIConnectionTimeoutError',
]);

/** How far down an error's `cause` chain a refused redirect is looked for. */
const MAX_CAUSE_DEPTH = 4;
/** What undici's fetch reports for a redirect refused under `redirect: 'error'` (the cause of its "fetch failed"). */
const REDIRECT_REFUSED = /unexpected redirect/i;

/**
 * Whether `err`, or an error in its `cause` chain, is fetch refusing a redirect (`redirect: 'error'`
 * on every provider call, so a key header never follows one to another host). The Anthropic SDK
 * wraps that failure in an `APIConnectionError`; the other adapters let the fetch TypeError through.
 * The text is only matched here, never copied.
 */
function isRedirectRefused(err: unknown): boolean {
  let cur: unknown = err;
  for (let depth = 0; depth < MAX_CAUSE_DEPTH && cur instanceof Error; depth += 1) {
    if (REDIRECT_REFUSED.test(cur.message)) return true;
    cur = cur.cause;
  }
  return false;
}

/**
 * Whether `err` is a connection that dropped or timed out before the provider answered. A refused
 * redirect is not: it is deterministic, so a retry would only repeat it after the backoff.
 */
function isDroppedConnection(err: unknown): boolean {
  return err instanceof Error && TRANSIENT_ERROR_NAMES.has(err.name) && !isRedirectRefused(err);
}

/** Longest wait a provider's Retry-After may impose on one retry. */
const MAX_RETRY_AFTER_MS = 20_000;
const MS_PER_SECOND = 1000;

/** The provider's Retry-After (whole seconds) in ms, capped; undefined when absent or unusable. */
function retryAfterMs(err: unknown): number | undefined {
  const headers = (err as { headers?: { get?: (name: string) => unknown } } | null)?.headers;
  const raw = typeof headers?.get === 'function' ? headers.get('retry-after') : undefined;
  const seconds = typeof raw === 'string' ? Number(raw) : Number.NaN;
  if (!Number.isFinite(seconds) || seconds < 0) return undefined;
  return Math.min(seconds * MS_PER_SECOND, MAX_RETRY_AFTER_MS);
}

function isRetryable(status: number | undefined, err: unknown): boolean {
  if (status === undefined) return isDroppedConnection(err);
  return status === HTTP_RATE_LIMITED || status >= HTTP_SERVER_ERROR_MIN;
}

/** Fixed message for a rejected credential: never carries key material or provider detail. */
const UNAUTHENTICATED_MESSAGE = 'model provider rejected the credential';

/** Names the upstream status (a number, never provider text) so the failure record shows it. */
function statusSuffix(status: number | undefined): string {
  return status === undefined ? '(no HTTP status)' : '(HTTP ' + String(status) + ')';
}

/** Metadata that gives callers the provider's HTTP status as a number (none without a status). */
function statusMetadata(status: number | undefined, tooLong = false): Headers {
  const headers = new Headers();
  if (status !== undefined) headers.set(UPSTREAM_STATUS_HEADER, String(status));
  if (tooLong) headers.set(CONTEXT_TOO_LONG_HEADER, '1');
  return headers;
}

/** The provider's own error code for a prompt past the context window (OpenAI and compatibles). */
const CONTEXT_LENGTH_CODE = 'context_length_exceeded';

/**
 * Provider wording for a prompt past the context window: Anthropic "prompt is too long", OpenAI
 * "maximum context length", compatibles "too many tokens" or "input token count ... exceeds".
 */
const CONTEXT_TOO_LONG_TEXT =
  /prompt is too long|maximum context length|context (?:length|window)|too many tokens|input token count.*exceeds|request too large/i;

/**
 * Whether the provider refused `err` because the conversation is past the model's context window:
 * always for a 413; for a 400 or 422 only when the SDK error's code or message says so. The text
 * is only matched here, never copied: the failure the caller sees carries a fixed message.
 */
function isContextTooLong(status: number | undefined, err: unknown): boolean {
  if (status === HTTP_PAYLOAD_TOO_LARGE) return true;
  if (status !== HTTP_BAD_REQUEST && status !== HTTP_UNPROCESSABLE) return false;
  const e = err as { code?: unknown; message?: unknown } | null;
  if (e?.code === CONTEXT_LENGTH_CODE) return true;
  return typeof e?.message === 'string' && CONTEXT_TOO_LONG_TEXT.test(e.message);
}

/** Fixed message for a provider that answered with a redirect, which is refused. */
const REDIRECT_REFUSED_MESSAGE = 'model provider unavailable (redirect refused)';

function toConnectError(status: number | undefined, tooLong = false): ConnectError {
  const metadata = statusMetadata(status, tooLong);
  if (status === HTTP_UNAUTHORIZED || status === HTTP_FORBIDDEN) {
    return new ConnectError(UNAUTHENTICATED_MESSAGE, Code.Unauthenticated, metadata);
  }
  if (status === HTTP_RATE_LIMITED) {
    return new ConnectError(
      'model provider rate limited ' + statusSuffix(status),
      Code.ResourceExhausted,
      metadata,
    );
  }
  if (status !== undefined && REJECTED_REQUEST_STATUSES.has(status)) {
    // Not an outage, and a retry sends the same request: never "the provider didn't respond".
    return new ConnectError(
      'model provider rejected the request ' + statusSuffix(status),
      Code.InvalidArgument,
      metadata,
    );
  }
  return new ConnectError(
    'model provider unavailable ' + statusSuffix(status),
    Code.Unavailable,
    metadata,
  );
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

interface AttemptState {
  retries: number;
  stallRetries: number;
  reauthed: boolean;
}

interface FailureCtx {
  deps: GenerateDeps;
  userId: string;
  ref: ModelRef;
  cred: Credential | undefined;
  state: AttemptState;
  taskId: string | undefined;
}

/**
 * Log fields for a failed attempt: model, task and, for a stalled stream, the stall reason and
 * timing. Never prompt or message content.
 */
function logFields(ctx: FailureCtx, err: unknown): Record<string, unknown> {
  const stall = err instanceof StreamStalledError ? err.details : undefined;
  return { ...ctx.ref, ...stall, taskId: ctx.taskId };
}

/** Log a terminal provider failure (metadata only) and map it to a ConnectError. */
function failProvider(ctx: FailureCtx, err: unknown, status: number | undefined): ConnectError {
  if (status === undefined && isRedirectRefused(err)) {
    ctx.deps.logger.warn(
      { ...logFields(ctx, err), reason: 'redirect_refused' },
      'model provider call failed',
    );
    return new ConnectError(REDIRECT_REFUSED_MESSAGE, Code.Unavailable);
  }
  ctx.deps.logger.warn({ ...logFields(ctx, err), status }, 'model provider call failed');
  return toConnectError(status, isContextTooLong(status, err));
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

/** Fixed message of a call the caller cancelled. */
const CANCELLED_MESSAGE = 'model call cancelled by the caller';

/**
 * Throw `Canceled` once `signal` has fired: the caller cancelled (or went away), so no further
 * attempt starts and a failure caused by the abort is neither retried, failed over nor logged as
 * a provider failure.
 * @param signal - the request's abort signal; undefined never throws.
 */
function throwIfCancelled(signal: AbortSignal | undefined): void {
  if (signal?.aborted === true) throw new ConnectError(CANCELLED_MESSAGE, Code.Canceled);
}

/** Back off and report true when `err` is a stalled stream with stall retries left. */
async function retryStall(ctx: FailureCtx, err: unknown): Promise<boolean> {
  const { deps, state } = ctx;
  if (!(err instanceof StreamStalledError) || state.stallRetries >= MAX_STALL_RETRIES) return false;
  state.stallRetries += 1;
  deps.logger.warn(
    { ...logFields(ctx, err), attempt: state.stallRetries },
    'model provider stream stalled; retrying',
  );
  await deps.sleep(BACKOFF_BASE_MS);
  return true;
}

/** Recover (401 once), retry a stall once, back off (429/5xx) or throw; returning means "try again". */
async function handleFailure(ctx: FailureCtx, err: unknown): Promise<void> {
  const { deps, userId, ref, cred, state } = ctx;
  if (err instanceof ConnectError) throw err;
  if (await retryStall(ctx, err)) return;
  const status = statusOf(err);
  if (status === HTTP_UNAUTHORIZED && !state.reauthed && cred !== undefined) {
    state.reauthed = true;
    await recoverUnauthorized(deps, userId, ref, cred);
  } else if (isRetryable(status, err) && state.retries < MAX_RETRIES) {
    const backoff = BACKOFF_BASE_MS * BACKOFF_FACTOR ** state.retries;
    await deps.sleep(Math.max(backoff, retryAfterMs(err) ?? 0));
    state.retries += 1;
  } else {
    // A 401 here follows a successful refresh: the token was revoked, so ask for a new sign-in.
    if (status === HTTP_UNAUTHORIZED && cred !== undefined) {
      await markRevoked(deps, userId, ref, cred);
    }
    throw failProvider(ctx, err, status);
  }
}

/**
 * Run `invoke` against the provider with the requesting user's own credential: refresh expired
 * subscription tokens first, recover once from a 401, then retry 429/5xx and dropped connections with exponential
 * backoff (never shorter than the provider's Retry-After), mapping a terminal failure to a ConnectError. A ConnectError thrown by `invoke` is
 * rethrown as it is, never retried or remapped. Once `signal` has fired no further attempt
 * starts, and the call (also one that failed because the signal aborted it) ends as `Canceled`.
 * @param deps - gateway dependencies.
 * @param userId - owner of the credential (validated ULID).
 * @param ref - resolved model.
 * @param invoke - one attempt with the adapter for the selected credential and its auth.
 * @param signal - optional abort signal.
 * @param taskId - task the call belongs to, for the failure logs.
 * @returns what `invoke` returned.
 */
export async function withProviderCredential<T>(
  deps: GenerateDeps,
  userId: string,
  ref: ModelRef,
  invoke: (adapter: ProviderAdapter, auth: ProviderAuth) => Promise<T>,
  signal?: AbortSignal,
  taskId?: string,
): Promise<T> {
  const state: AttemptState = { retries: 0, stallRetries: 0, reauthed: false };
  for (;;) {
    throwIfCancelled(signal);
    let cred: Credential | undefined;
    try {
      cred = await usableCredential(deps, userId, ref);
      return await invoke(adapterFor(deps.adapters, ref.provider, cred), toAuth(cred));
    } catch (err) {
      if (signal?.aborted === true) {
        deps.logger.info({ ...ref, taskId }, 'model provider call cancelled');
        throwIfCancelled(signal);
      }
      await handleFailure({ deps, userId, ref, cred, state, taskId }, err);
    }
  }
}

/**
 * Call the provider with the requesting user's own credential: refresh expired subscription
 * tokens first, recover once from a 401, then retry 429/5xx with exponential backoff. The
 * adapter aborts the upstream call when `request.signal` fires; the call then ends as `Canceled`.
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
  return withProviderCredential(deps, userId, ref, invoke, request.signal, request.taskId);
}
