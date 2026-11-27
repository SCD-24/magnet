import type { createLogger } from '@magnet/service-kit';

type Logger = ReturnType<typeof createLogger>;

/** Fraction of the token's lease after which it is renewed (renew at half the lease, as Vault Agent does). */
const RENEW_AT_FRACTION = 0.5;
const MS_PER_SECOND = 1_000;
/** Never renew more often than this, whatever lease Vault reports. */
export const MIN_RENEW_INTERVAL_MS = 30_000;
/** Never wait longer than this between renewals, so a long lease is still checked daily. */
export const MAX_RENEW_INTERVAL_MS = 86_400_000;
/** Wait before trying again after a network error or a 5xx. */
export const RETRY_INTERVAL_MS = 60_000;
/** Max time one renew call may take. */
export const RENEW_TIMEOUT_MS = 5_000;
const HTTP_BAD_REQUEST = 400;
const HTTP_FORBIDDEN = 403;

/** Options for {@link startTokenRenewal}. */
export interface TokenRenewalOptions {
  addr: string;
  token: string;
  logger: Logger;
  fetch?: typeof fetch;
  /** Clock for the lease deadline, in ms since the epoch. Default: `Date.now`. */
  now?: () => number;
  /** Schedule `fn` after `ms`; returns the cancel function. Default: an unref'd `setTimeout`. */
  schedule?: (fn: () => void, ms: number) => () => void;
}

/** Handle to a running renewal loop. */
export interface TokenRenewal {
  /** Stop renewing; a renew call in flight is ignored when it ends. */
  stop: () => void;
  /**
   * Why the service's Vault token can no longer be relied on, or undefined. Only a loop that ended by itself
   * (400/403 or a token that is not renewable) can answer: once the lease of the last successful renewal is
   * over, the token is expired and every Vault call fails, so /healthz must say so (#819, infosec I1 on #1112).
   * Before that, and when no renewal ever succeeded, it stays undefined: a 403 on the first call may only mean
   * that `auth/token/renew-self` is not allowed while the token itself still works.
   */
  notReady: () => string | undefined;
}

const defaultSchedule = (fn: () => void, ms: number): (() => void) => {
  const timer = setTimeout(fn, ms);
  timer.unref();
  return () => clearTimeout(timer);
};

/** The delay until the next renewal for a lease of `leaseSeconds`. */
export function nextRenewDelayMs(leaseSeconds: number): number {
  const wanted = leaseSeconds * MS_PER_SECOND * RENEW_AT_FRACTION;
  return Math.min(MAX_RENEW_INTERVAL_MS, Math.max(MIN_RENEW_INTERVAL_MS, wanted));
}

/** Reads `auth.lease_duration` and `auth.renewable` from a renew-self reply; undefined when it has neither. */
function readAuth(body: unknown): { lease: number; renewable: boolean } | undefined {
  const auth = (body as { auth?: { lease_duration?: unknown; renewable?: unknown } } | null)?.auth;
  if (typeof auth?.lease_duration !== 'number' || typeof auth.renewable !== 'boolean') {
    return undefined;
  }
  return { lease: auth.lease_duration, renewable: auth.renewable };
}

/** `leaseMs` is the lease Vault reported on a successful call. */
type Outcome = { next: number; leaseMs?: number } | { stop: string; leaseMs?: number };

/** Calls `auth/token/renew-self`; undefined when Vault cannot be reached (the token is never logged). */
async function callRenewSelf(opts: TokenRenewalOptions): Promise<Response | undefined> {
  const doFetch = opts.fetch ?? fetch;
  try {
    return await doFetch(`${opts.addr.replace(/\/+$/, '')}/v1/auth/token/renew-self`, {
      method: 'POST',
      headers: { 'X-Vault-Token': opts.token },
      signal: AbortSignal.timeout(RENEW_TIMEOUT_MS),
      // The token goes in a header: never follow a redirect to another host (#819, infosec I2).
      redirect: 'error',
    });
  } catch {
    return undefined;
  }
}

/**
 * One renewal. A transient failure asks for a retry; a 400 or 403 (the token is revoked, expired or may not renew)
 * or a token that is not renewable ends the loop, because trying again cannot help.
 */
async function renewOnce(opts: TokenRenewalOptions): Promise<Outcome> {
  const res = await callRenewSelf(opts);
  const retry = (why: string): Outcome => {
    opts.logger.warn(`vault token renewal failed: ${why}; retrying`);
    return { next: RETRY_INTERVAL_MS };
  };
  if (res === undefined) return retry('Vault unreachable');
  if (res.status === HTTP_BAD_REQUEST || res.status === HTTP_FORBIDDEN) {
    return {
      stop: `Vault answered ${res.status}: the token is revoked, expired or may not renew itself`,
    };
  }
  if (!res.ok) return retry(`Vault answered ${res.status}`);
  const auth = readAuth(await res.json().catch(() => undefined));
  if (auth === undefined) return retry('the reply had no lease');
  opts.logger.debug(`vault token renewed; lease ${auth.lease}s`);
  const leaseMs = auth.lease * MS_PER_SECOND;
  if (!auth.renewable) return { stop: 'the token is not renewable', leaseMs };
  return { next: nextRenewDelayMs(auth.lease), leaseMs };
}

/** What the loop knows: stopped by the caller, ended by itself, when the last lease ends, the timer to cancel. */
interface RenewalState {
  stopped: boolean;
  ended?: string;
  validUntil?: number;
  cancel?: () => void;
}

/**
 * Keep the service's own Vault token alive (#819: per-service tokens have a finite TTL and nothing renewed
 * them). Renews at once, then at half of each reported lease. The token itself never changes, so the
 * credential store keeps using the value it was started with.
 * @param opts - Vault address, token, logger and test hooks.
 * @returns a handle whose `stop` ends the loop.
 */
export function startTokenRenewal(opts: TokenRenewalOptions): TokenRenewal {
  const schedule = opts.schedule ?? defaultSchedule;
  const now = opts.now ?? Date.now;
  const state: RenewalState = { stopped: false };
  const run = async (): Promise<void> => {
    const outcome = await renewOnce(opts);
    if (state.stopped) return;
    if (outcome.leaseMs !== undefined) state.validUntil = now() + outcome.leaseMs;
    if ('stop' in outcome) {
      state.ended = outcome.stop;
      opts.logger.error(`vault token renewal stopped: ${outcome.stop}`);
      return;
    }
    state.cancel = schedule(() => void run(), outcome.next);
  };
  void run();
  return {
    stop: () => {
      state.stopped = true;
      state.cancel?.();
    },
    notReady: () => expiredReason(state.ended, state.validUntil, now()),
  };
}

/** The `notReady` text: the loop ended by itself and the last lease Vault granted is over. */
function expiredReason(
  ended: string | undefined,
  validUntil: number | undefined,
  at: number,
): string | undefined {
  if (ended === undefined || validUntil === undefined || at < validUntil) return undefined;
  return `the Vault token has expired: renewal stopped (${ended}) and its last lease is over`;
}
