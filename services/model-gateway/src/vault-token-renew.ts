import type { createLogger } from '@magnet/service-kit';

type Logger = ReturnType<typeof createLogger>;

const RENEW_AT_FRACTION = 0.5;
const MS_PER_SECOND = 1_000;
export const MIN_RENEW_INTERVAL_MS = 30_000;
export const MAX_RENEW_INTERVAL_MS = 86_400_000;
export const RETRY_INTERVAL_MS = 60_000;
export const RENEW_TIMEOUT_MS = 5_000;
const HTTP_BAD_REQUEST = 400;
const HTTP_FORBIDDEN = 403;

export interface TokenRenewalOptions {
  addr: string;
  token: string;
  logger: Logger;
  fetch?: typeof fetch;
  now?: () => number;
  schedule?: (fn: () => void, ms: number) => () => void;
}

export interface TokenRenewal {
  stop: () => void;
  notReady: () => string | undefined;
}

const defaultSchedule = (fn: () => void, ms: number): (() => void) => {
  const timer = setTimeout(fn, ms);
  timer.unref();
  return () => clearTimeout(timer);
};

export function nextRenewDelayMs(leaseSeconds: number): number {
  const wanted = leaseSeconds * MS_PER_SECOND * RENEW_AT_FRACTION;
  return Math.min(MAX_RENEW_INTERVAL_MS, Math.max(MIN_RENEW_INTERVAL_MS, wanted));
}

function readAuth(body: unknown): { lease: number; renewable: boolean } | undefined {
  const auth = (body as { auth?: { lease_duration?: unknown; renewable?: unknown } } | null)?.auth;
  if (typeof auth?.lease_duration !== 'number' || typeof auth.renewable !== 'boolean') {
    return undefined;
  }
  return { lease: auth.lease_duration, renewable: auth.renewable };
}

type Outcome = { next: number; leaseMs?: number } | { stop: string; leaseMs?: number };

async function callSelf(
  opts: TokenRenewalOptions,
  path: 'renew-self' | 'lookup-self',
  method: 'GET' | 'POST',
): Promise<Response | undefined> {
  const doFetch = opts.fetch ?? fetch;
  try {
    return await doFetch(`${opts.addr.replace(/\/+$/, '')}/v1/auth/token/${path}`, {
      method,
      headers: { 'X-Vault-Token': opts.token },
      signal: AbortSignal.timeout(RENEW_TIMEOUT_MS),
      redirect: 'error',
    });
  } catch {
    return undefined;
  }
}

const isRefusal = (res: Response): boolean =>
  res.status === HTTP_BAD_REQUEST || res.status === HTTP_FORBIDDEN;

function retryOutcome(opts: TokenRenewalOptions, why: string): Outcome {
  opts.logger.warn(`vault token renewal failed: ${why}; retrying`);
  return { next: RETRY_INTERVAL_MS };
}

function readTtl(body: unknown): number | undefined {
  const ttl = (body as { data?: { ttl?: unknown } } | null)?.data?.ttl;
  return typeof ttl === 'number' ? ttl : undefined;
}

async function lookupAfterRefusal(opts: TokenRenewalOptions, why: string): Promise<Outcome> {
  const res = await callSelf(opts, 'lookup-self', 'GET');
  if (res === undefined) return retryOutcome(opts, 'Vault unreachable on lookup-self');
  if (isRefusal(res)) {
    return { stop: `${why}; lookup-self answered ${res.status} too`, leaseMs: 0 };
  }
  if (!res.ok) return retryOutcome(opts, `Vault answered ${res.status} on lookup-self`);
  const ttl = readTtl(await res.json().catch(() => undefined));
  if (ttl === undefined || ttl <= 0) return { stop: why };
  return { stop: why, leaseMs: ttl * MS_PER_SECOND };
}

async function renewOnce(opts: TokenRenewalOptions, leaseKnown: boolean): Promise<Outcome> {
  const res = await callSelf(opts, 'renew-self', 'POST');
  const retry = (why: string): Outcome => retryOutcome(opts, why);
  if (res === undefined) return retry('Vault unreachable');
  if (isRefusal(res)) {
    const why = `Vault answered ${res.status}: the token is revoked, expired or may not renew itself`;
    return leaseKnown ? { stop: why } : lookupAfterRefusal(opts, why);
  }
  if (!res.ok) return retry(`Vault answered ${res.status}`);
  const auth = readAuth(await res.json().catch(() => undefined));
  if (auth === undefined) return retry('the reply had no lease');
  opts.logger.debug(`vault token renewed; lease ${auth.lease}s`);
  const leaseMs = auth.lease * MS_PER_SECOND;
  if (!auth.renewable) return { stop: 'the token is not renewable', leaseMs };
  return { next: nextRenewDelayMs(auth.lease), leaseMs };
}

interface RenewalState {
  stopped: boolean;
  ended?: string;
  validUntil?: number;
  cancel?: () => void;
}

export function startTokenRenewal(opts: TokenRenewalOptions): TokenRenewal {
  const schedule = opts.schedule ?? defaultSchedule;
  const now = opts.now ?? Date.now;
  const state: RenewalState = { stopped: false };
  const run = async (): Promise<void> => {
    const outcome = await renewOnce(opts, state.validUntil !== undefined);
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

function expiredReason(
  ended: string | undefined,
  validUntil: number | undefined,
  at: number,
): string | undefined {
  if (ended === undefined || validUntil === undefined || at < validUntil) return undefined;
  return `the Vault token has expired: renewal stopped (${ended}) and its last lease is over`;
}
