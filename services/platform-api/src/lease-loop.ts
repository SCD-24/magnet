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
export const LEASE_RENEW_MS = HOURS_PER_DAY * MINUTES_PER_HOUR * MS_PER_MINUTE;
const BACKOFF_START_MINUTES = 5;
const BACKOFF_FACTOR = 2;
export const LEASE_BACKOFF_START_MS = BACKOFF_START_MINUTES * MS_PER_MINUTE;
export const LEASE_BACKOFF_MAX_MS = MINUTES_PER_HOUR * MS_PER_MINUTE;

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

export interface LeaseLoopOptions extends LicenseDeps {
  logger: Logger;
  resolver: LeaseCapResolver;
  clearUserCache: () => void;
  adminEmails?: (() => readonly string[]) | undefined;
  post?: PostForBody | undefined;
}

export interface LeaseLoop {
  runNow(): Promise<LeaseRunOutcome>;
  applyCap(): Promise<void>;
  idle(): Promise<void>;
  stop(): Promise<void>;
}

const codeOf = (err: unknown): { code?: string } => {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? { code } : {};
};

const currentAdminEmails = (): string[] => [...parseAdminEmails(process.env.MAGNET_ADMIN_EMAILS)];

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
  private applying = false;
  private heldUntil: number | undefined;

  constructor(private readonly o: LeaseLoopOptions) {}

  private now(): number {
    return (this.o.now ?? Date.now)();
  }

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

  start(): void {
    this.o.resolver.onResolved((cap) => {
      if (!this.applying && this.lastApplied !== undefined && cap !== this.lastApplied) {
        void this.enqueue(() => this.applyVerified(), undefined);
      }
    });
    void this.enqueue(() => this.applyVerified(), undefined);
    void this.runNow();
  }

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
      await this.applyVerified();
      return 'busy';
    }
    if (claim.result !== 'key_changed') await this.afterWrite(claim.result);
    return claim.result;
  }

  private async held(ctx: LicenseContext): Promise<LeaseClaims | null> {
    const check = {
      instanceId: ctx.instanceId,
      nowSeconds: Math.floor(this.now() / MS_PER_SECOND),
      lastServerTimeSeconds: lastServerSeconds(ctx.row),
    };
    return countingLease(ctx.row?.responseJws, check, { publicKeys: this.o.licensePublicKeys });
  }

  private kept(ctx: LicenseContext): Promise<LeaseClaims | null> {
    const nowSeconds = Math.floor(this.now() / MS_PER_SECOND);
    const options = { publicKeys: this.o.licensePublicKeys };
    return keptLease(ctx.row?.responseJws, ctx.instanceId, nowSeconds, options);
  }

  private ask(endpoint: URL, key: string, keyId: string, instanceId: string): Promise<LeaseAnswer> {
    return requestLease({
      ...{ endpoint, key, keyId, instanceId },
      post: this.o.post ?? postJsonForBody(),
      verify: { publicKeys: this.o.licensePublicKeys },
    });
  }

  private async afterWrite(outcome: LeaseRunOutcome): Promise<void> {
    if (outcome === 'active' || outcome === 'revoked' || outcome === 'rejected') {
      const ctx = await readLicenseContext(this.o);
      const held = await this.held(ctx);
      this.heldUntil = held ? held.expiresAt * MS_PER_SECOND : undefined;
    }
    await this.applyVerified();
  }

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

  private waitAfter(outcome: LeaseRunOutcome): number {
    const failed = outcome === 'failed' || outcome === 'rejected' || outcome === 'internal_error';
    this.failures = failed ? this.failures + 1 : 0;
    if (!failed) return LEASE_RENEW_MS;
    const backoff = LEASE_BACKOFF_START_MS * BACKOFF_FACTOR ** (this.failures - 1);
    return Math.min(backoff, LEASE_BACKOFF_MAX_MS);
  }
}

export function startLeaseLoop(o: LeaseLoopOptions): LeaseLoop {
  const runner = new LeaseLoopRunner(o);
  runner.start();
  return runner;
}

export interface Licensing {
  renewLease(): Promise<LeaseRunOutcome>;
  applyCap(): Promise<void>;
  stop(): Promise<void>;
}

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
