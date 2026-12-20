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

export const MAX_RETRIES = 4;
export const MAX_STALL_RETRIES = 1;
export const BACKOFF_BASE_MS = 500;
export { REFRESH_SKEW_MS } from './connected.js';

const BACKOFF_FACTOR = 2;
const HTTP_UNAUTHORIZED = 401;
const HTTP_FORBIDDEN = 403;
const HTTP_RATE_LIMITED = 429;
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

const TRANSIENT_ERROR_NAMES: ReadonlySet<string> = new Set([
  'APIConnectionError',
  'APIConnectionTimeoutError',
]);

const MAX_CAUSE_DEPTH = 4;
const REDIRECT_REFUSED = /unexpected redirect/i;

function isRedirectRefused(err: unknown): boolean {
  let cur: unknown = err;
  for (let depth = 0; depth < MAX_CAUSE_DEPTH && cur instanceof Error; depth += 1) {
    if (REDIRECT_REFUSED.test(cur.message)) return true;
    cur = cur.cause;
  }
  return false;
}

function isDroppedConnection(err: unknown): boolean {
  return err instanceof Error && TRANSIENT_ERROR_NAMES.has(err.name) && !isRedirectRefused(err);
}

const MAX_RETRY_AFTER_MS = 20_000;
const MS_PER_SECOND = 1000;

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

const UNAUTHENTICATED_MESSAGE = 'model provider rejected the credential';

function statusSuffix(status: number | undefined): string {
  return status === undefined ? '(no HTTP status)' : '(HTTP ' + String(status) + ')';
}

function statusMetadata(status: number | undefined, tooLong = false): Headers {
  const headers = new Headers();
  if (status !== undefined) headers.set(UPSTREAM_STATUS_HEADER, String(status));
  if (tooLong) headers.set(CONTEXT_TOO_LONG_HEADER, '1');
  return headers;
}

const CONTEXT_LENGTH_CODE = 'context_length_exceeded';

const CONTEXT_TOO_LONG_TEXT =
  /prompt is too long|maximum context length|context (?:length|window)|too many tokens|input token count.*exceeds|request too large/i;

function isContextTooLong(status: number | undefined, err: unknown): boolean {
  if (status === HTTP_PAYLOAD_TOO_LARGE) return true;
  if (status !== HTTP_BAD_REQUEST && status !== HTTP_UNPROCESSABLE) return false;
  const e = err as { code?: unknown; message?: unknown } | null;
  if (e?.code === CONTEXT_LENGTH_CODE) return true;
  return typeof e?.message === 'string' && CONTEXT_TOO_LONG_TEXT.test(e.message);
}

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

function logFields(ctx: FailureCtx, err: unknown): Record<string, unknown> {
  const stall = err instanceof StreamStalledError ? err.details : undefined;
  return { ...ctx.ref, ...stall, taskId: ctx.taskId };
}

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

async function recoverUnauthorized(
  deps: GenerateDeps,
  userId: string,
  ref: ModelRef,
  cred: Credential,
): Promise<void> {
  if (cred.kind === 'api_key') deps.store.invalidate(userId, ref.provider);
  else await deps.oauth.refresh(userId, ref.provider);
}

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

const CANCELLED_MESSAGE = 'model call cancelled by the caller';

function throwIfCancelled(signal: AbortSignal | undefined): void {
  if (signal?.aborted === true) throw new ConnectError(CANCELLED_MESSAGE, Code.Canceled);
}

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
    if (status === HTTP_UNAUTHORIZED && cred !== undefined) {
      await markRevoked(deps, userId, ref, cred);
    }
    throw failProvider(ctx, err, status);
  }
}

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

export async function callProvider(
  deps: GenerateDeps,
  userId: string,
  ref: ModelRef,
  request: ProviderRequest,
): Promise<ProviderReply> {
  const invoke = (adapter: ProviderAdapter, auth: ProviderAuth) => adapter.generate(auth, request);
  return withProviderCredential(deps, userId, ref, invoke, request.signal, request.taskId);
}
