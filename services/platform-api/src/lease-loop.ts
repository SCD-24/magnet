/**
 * The lease loop: asks the license server for a lease, stores it, and keeps the accounts within the
 * verified cap. One self-rescheduling, unref'd `setTimeout`; every step runs on one in-process
 * queue, so a `PUT /v1/admin/license` request never overlaps a scheduled one, and a session
 * advisory lock (`withRenewalClaim`) lets one replica request at a time.
 *
 * - Startup: the stored lease is verified and `registry.apply_account_cap` runs with that cap
 *   first, then the request (when a key and a usable MAGNET_LICENSE_SERVER_URL are set), so a
 *   restart with a valid lease never suspends and restores.
 * - Schedule: 24 h after a decision; after a failure 5 min, doubling up to 1 h; never later than
 *   the held lease's expires_at, where a run happens too (also with no usable key). An expiry
 *   already past (a stale one, when the database is down) never shortens the backoff.
 * - Handling (lease contract): active stores the lease; revoked/revoked clears it at once;
 *   unknown_key / bound_elsewhere keep any authentic, unexpired stored lease, even while a clock
 *   rollback stops it counting (reason recorded for the key asked with, retried), and otherwise
 *   leave none (state `invalid`); any other failure keeps the lease
 *   with last_renewal_ok false. The held lease is the stored one whichever key it was issued for
 *   (held-lease.ts), so after a key change it counts until it expires or an answer for the new
 *   key replaces or revokes it; a fresh answer must still match the key asked with.
 * - A run that makes no request (no URL, no usable key) applies the verified cap if it changed or
 *   was never applied, and is retried with backoff when that fails.
 * - After every write, at expiry, and whenever the resolver sees a cap different from the last
 *   one applied, apply_account_cap runs with the VERIFIED cap and the current MAGNET_ADMIN_EMAILS,
 *   then this process's user cache is cleared. A cap that could not be read is never applied.
 *
 * Logs carry the outcome, a failure name and the HTTP status only: never the key or the token.
 */
import { parseAdminEmails } from '@magnet/service-kit';
import type { LeaseClaims, Logger } from '@magnet/service-kit';
import { setAccountCapResolver } from './account-cap.js';
import { countingLease, keptLease } from './held-lease.js';
import { createLeaseCapResolver } from './lease-cap.js';
import type { LeaseCapResolver } from './lease-cap.js';
import { leaseEndpointOf, postJsonForBody, requestLease } from './lease-client.js';
import type { LeaseAnswer, PostForBody } from './lease-client.js';
import { lastServerSeconds, readLicenseContext } from './license-status.js';
import type { LicenseContext, LicenseDeps } from './license-status.js';
import { applyAccountCap, withRenewalClaim, writeLease } from './lease-store.js';
import type { LeaseChange } from './lease-store.js';

const MS_PER_SECOND = 1000;
const MS_PER_MINUTE = 60_000;
const MINUTES_PER_HOUR = 60;
const HOURS_PER_DAY = 24;
/** Renewal interval after a decision. */
export const LEASE_RENEW_MS = HOURS_PER_DAY * MINUTES_PER_HOUR * MS_PER_MINUTE;
const BACKOFF_START_MINUTES = 5;
/** Each failed attempt multiplies the wait by this. */
const BACKOFF_FACTOR = 2;
/** First retry after a failure. */
export const LEASE_BACKOFF_START_MS = BACKOFF_START_MINUTES * MS_PER_MINUTE;
/** Longest retry wait. */
export const LEASE_BACKOFF_MAX_MS = MINUTES_PER_HOUR * MS_PER_MINUTE;

/** What one run did. */
export type LeaseRunOutcome =
  | 'no_url'
  | 'no_key'
  | 'busy'
  | 'active'
  | 'revoked'
  | 'rejected'
  | 'failed'
  | 'key_changed'
  | 'internal_error'
  | 'stopped';

/** Options of {@link startLeaseLoop}. */
export interface LeaseLoopOptions extends LicenseDeps {
  logger: Logger;
  resolver: LeaseCapResolver;
  /** Drops this process's EnsureUser cache (user-cache.ts `clear`). */
  clearUserCache: () => void;
  /** The current verified admin list; defaults to MAGNET_ADMIN_EMAILS read per call. */
  adminEmails?: (() => readonly string[]) | undefined;
  /** HTTP client (test seam); {@link postJsonForBody} in production. */
  post?: PostForBody | undefined;
}

/** Handle to the loop. */
export interface LeaseLoop {
  /** Run a request now (after anything queued) and resolve with its outcome. */
  runNow(): Promise<LeaseRunOutcome>;
  /** Apply the verified cap now (after anything queued); a suspended listed admin signed in. */
  applyCap(): Promise<void>;
  /** Resolve once the queue is empty (tests). */
  idle(): Promise<void>;
  /** Cancel the timer and wait for the step in flight. */
  stop(): Promise<void>;
}

/** The Postgres error code of `err` as a log field, or nothing. Never the message. */
const codeOf = (err: unknown): { code?: string } => {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? { code } : {};
};

/** The current verified admin list: MAGNET_ADMIN_EMAILS, read on every call. */
const currentAdminEmails = (): string[] => [...parseAdminEmails(process.env.MAGNET_ADMIN_EMAILS)];

/**
 * The row change for a verified answer or a failure, per the handling rules.
 * @param answer - the answer for the key asked with.
 * @param kept - the authentic, unexpired stored lease for whichever key, clock rollback not judged
 *   (held-lease.ts `keptLease`): a rejection never deletes it.
 * @param nowMs - now.
 * @param askedKeyId - key_id of the key asked with; a failure is recorded for it.
 */
function changeOf(
  answer: LeaseAnswer,
  kept: LeaseClaims | null,
  nowMs: number,
  askedKeyId: string,
): LeaseChange {
  if (!answer.ok) return { kind: 'failed', error: answer.error, keyId: askedKeyId, nowMs };
  const { decision } = answer;
  if (decision.status === 'active') {
    return { kind: 'active', token: answer.token, kid: answer.kid, lease: decision.lease, nowMs };
  }
  if (decision.reason !== 'revoked' && kept !== null) {
    return { kind: 'failed', error: decision.reason, keyId: askedKeyId, nowMs };
  }
  const status = decision.reason === 'revoked' ? 'revoked' : 'invalid';
  const { reason, keyId, serverTime } = decision;
  return { kind: 'cleared', status, reason, keyId, serverTime, nowMs };
}

/** The outcome name of a change. */
function outcomeOf(change: LeaseChange): 'active' | 'failed' | 'revoked' | 'rejected' {
  if (change.kind === 'active') return 'active';
  if (change.kind === 'failed') return 'failed';
  return change.status === 'revoked' ? 'revoked' : 'rejected';
}

class LeaseLoopRunner implements LeaseLoop {
  private queue: Promise<unknown> = Promise.resolve();
  private timer: NodeJS.Timeout | undefined;
  private stopped = false;
  private failures = 0;
  private lastApplied: number | undefined;
  /** True while a cap is being applied, so the resolver's own read does not queue another. */
  private applying = false;
  /** expires_at (epoch ms) of the lease held after the last run, if any. */
  private heldUntil: number | undefined;

  constructor(private readonly o: LeaseLoopOptions) {}

  private now(): number {
    return (this.o.now ?? Date.now)();
  }

  /** Queue `task`; a failure is logged, never thrown into the chain. */
  enqueue<T>(task: () => Promise<T>, fallback: T): Promise<T> {
    const run = this.queue.then(() => (this.stopped ? fallback : task()));
    const safe = run.catch((err: unknown) => {
      this.o.logger.warn({ event: 'license.step_failed', ...codeOf(err) }, 'license step failed');
      return fallback;
    });
    this.queue = safe;
    return safe;
  }

  runNow(): Promise<LeaseRunOutcome> {
    return this.enqueue(() => this.run(), 'stopped');
  }

  applyCap(): Promise<void> {
    return this.enqueue(async () => void (await this.applyVerified()), undefined);
  }

  async idle(): Promise<void> {
    await this.queue;
  }

  async stop(): Promise<void> {
    this.stopped = true;
    clearTimeout(this.timer);
    this.o.resolver.onResolved(undefined);
    await this.queue;
  }

  /** Startup: apply the stored verified cap, then request; watch the resolver for cap changes. */
  start(): void {
    this.o.resolver.onResolved((cap) => {
      if (!this.applying && this.lastApplied !== undefined && cap !== this.lastApplied) {
        void this.enqueue(() => this.applyVerified(), undefined);
      }
    });
    void this.enqueue(() => this.applyVerified(), undefined);
    void this.runNow();
  }

  /**
   * Apply the verified cap; skipped when it could not be read.
   * @param onlyIfChanged - skip it too when it is the cap last applied.
   * @returns false when the cap could not be read.
   */
  async applyVerified(onlyIfChanged = false): Promise<boolean> {
    this.o.resolver.invalidate();
    this.applying = true;
    const cap = await this.o.resolver.verifiedCap().finally(() => {
      this.applying = false;
    });
    if (cap === undefined) {
      this.o.logger.warn({ event: 'license.cap_not_applied' }, 'account cap not applied');
      return false;
    }
    if (onlyIfChanged && cap === this.lastApplied) return true;
    await applyAccountCap(this.o.pool, cap, (this.o.adminEmails ?? currentAdminEmails)());
    this.lastApplied = cap;
    this.o.clearUserCache();
    this.o.logger.info({ event: 'license.cap_applied', cap }, 'account cap applied');
    return true;
  }

  /** One request: read, claim, ask, write, apply, schedule. */
  async run(): Promise<LeaseRunOutcome> {
    const outcome = await this.attempt().catch((err: unknown) => {
      this.o.logger.warn({ event: 'license.lease_error', ...codeOf(err) }, 'lease request failed');
      return 'internal_error' as const;
    });
    this.o.logger.info({ event: 'license.lease_run', outcome }, 'lease run');
    if (outcome === 'key_changed') {
      void this.runNow();
      return outcome;
    }
    this.schedule(outcome);
    return outcome;
  }

  /** The request and its write. */
  private async attempt(): Promise<Exclude<LeaseRunOutcome, 'stopped'>> {
    const ctx = await readLicenseContext(this.o);
    const held = await this.held(ctx);
    this.heldUntil = held ? held.expiresAt * MS_PER_SECOND : undefined;
    if (ctx.endpoint === undefined || !ctx.key.ok) {
      const outcome = ctx.endpoint === undefined ? 'no_url' : 'no_key';
      return (await this.applyVerified(true)) ? outcome : 'internal_error';
    }
    const { endpoint, key } = { endpoint: ctx.endpoint, key: ctx.key };
    const guard = { keyId: key.keyId, fromEnvironment: ctx.keySource === 'environment' };
    const kept = await this.kept(ctx);
    const claim = await withRenewalClaim(this.o.pool, async (client) => {
      const answer = await this.ask(endpoint, key.key, guard.keyId, ctx.instanceId);
      const change = changeOf(answer, kept, this.now(), guard.keyId);
      const written = await writeLease(client, guard, change);
      return written === 'key_changed' ? 'key_changed' : outcomeOf(change);
    });
    if (!claim.claimed) {
      // Another replica is renewing; the cap is still re-applied (this may be the expiry run).
      await this.applyVerified();
      return 'busy';
    }
    if (claim.result !== 'key_changed') await this.afterWrite(claim.result);
    return claim.result;
  }

  /** The verified held lease that counts now (time judged), for whichever key, or null. */
  private async held(ctx: LicenseContext): Promise<LeaseClaims | null> {
    const check = {
      instanceId: ctx.instanceId,
      nowSeconds: Math.floor(this.now() / MS_PER_SECOND),
      lastServerTimeSeconds: lastServerSeconds(ctx.row),
    };
    return countingLease(ctx.row?.responseJws, check, { publicKeys: this.o.licensePublicKeys });
  }

  /** The stored lease a rejection must keep (authentic, unexpired; clock rollback not judged). */
  private kept(ctx: LicenseContext): Promise<LeaseClaims | null> {
    const nowSeconds = Math.floor(this.now() / MS_PER_SECOND);
    const options = { publicKeys: this.o.licensePublicKeys };
    return keptLease(ctx.row?.responseJws, ctx.instanceId, nowSeconds, options);
  }

  /** Make the HTTP request. */
  private ask(endpoint: URL, key: string, keyId: string, instanceId: string): Promise<LeaseAnswer> {
    return requestLease({
      ...{ endpoint, key, keyId, instanceId },
      post: this.o.post ?? postJsonForBody(),
      verify: { publicKeys: this.o.licensePublicKeys },
    });
  }

  /** Track the held lease's expiry and re-apply the cap after a write. */
  private async afterWrite(outcome: LeaseRunOutcome): Promise<void> {
    if (outcome === 'active' || outcome === 'revoked' || outcome === 'rejected') {
      const ctx = await readLicenseContext(this.o);
      const held = await this.held(ctx);
      this.heldUntil = held ? held.expiresAt * MS_PER_SECOND : undefined;
    }
    await this.applyVerified();
  }

  /**
   * Schedule the next run per the outcome, never past the held lease's expiry. An expiry that is
   * not in the future (stale after a failed read) is ignored, so a failure always backs off.
   */
  private schedule(outcome: LeaseRunOutcome): void {
    if (this.stopped || outcome === 'no_url') return;
    const now = this.now();
    const expiry =
      this.heldUntil !== undefined && this.heldUntil > now ? this.heldUntil : undefined;
    if (outcome === 'no_key' && expiry === undefined) return;
    const at =
      outcome === 'no_key'
        ? (expiry ?? now)
        : Math.min(now + this.waitAfter(outcome), expiry ?? Number.POSITIVE_INFINITY);
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.runNow(), Math.max(0, at - now));
    this.timer.unref();
  }

  /** The wait after a request: 24 h after a decision, backoff after a failure. */
  private waitAfter(outcome: LeaseRunOutcome): number {
    const failed = outcome === 'failed' || outcome === 'rejected' || outcome === 'internal_error';
    this.failures = failed ? this.failures + 1 : 0;
    if (!failed) return LEASE_RENEW_MS;
    const backoff = LEASE_BACKOFF_START_MS * BACKOFF_FACTOR ** (this.failures - 1);
    return Math.min(backoff, LEASE_BACKOFF_MAX_MS);
  }
}

/**
 * Start the loop: apply the stored verified cap, then request, then keep renewing.
 * @param o - pool, key, URL, logger, resolver, user cache clear and test seams.
 */
export function startLeaseLoop(o: LeaseLoopOptions): LeaseLoop {
  const runner = new LeaseLoopRunner(o);
  runner.start();
  return runner;
}

/** Handle of {@link startLicensing}. */
export interface Licensing {
  /** PUT /v1/admin/license: drop the cached cap and request a lease now. */
  renewLease(): Promise<LeaseRunOutcome>;
  /** Apply the verified cap and the current admin list now (a suspended listed admin signed in). */
  applyCap(): Promise<void>;
  /** Stop the loop and unregister the resolver. */
  stop(): Promise<void>;
}

/**
 * Register the verified-lease cap resolver with account-cap.ts, then start the lease loop.
 * @param o - pool, key, URL, logger and the user cache clear; no test seam is set in production.
 */
export function startLicensing(o: Omit<LeaseLoopOptions, 'resolver'>): Licensing {
  if (o.licenseServerUrl && leaseEndpointOf(o.licenseServerUrl, o.nodeEnv) === undefined) {
    const event = { event: 'license.server_url_unusable' };
    o.logger.warn(
      event,
      'MAGNET_LICENSE_SERVER_URL is not usable (https only in production); unset',
    );
  }
  const resolver = createLeaseCapResolver(o);
  setAccountCapResolver(() => resolver.cap());
  const loop = startLeaseLoop({ ...o, resolver });
  return {
    renewLease: () => {
      resolver.invalidate();
      return loop.runNow();
    },
    applyCap: () => loop.applyCap(),
    stop: async () => {
      await loop.stop();
      setAccountCapResolver(undefined);
    },
  };
}
