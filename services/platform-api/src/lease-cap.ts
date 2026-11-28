/**
 * The verified-lease account cap, registered with `setAccountCapResolver` (account-cap.ts). It reads
 * the stored `response_jws` and verifies it as the held lease (held-lease.ts: signature, kid, typ,
 * headers, the key_id it was signed with, instance_id of runtime.instance, not expired, clock check
 * against the stored last_server_time), so a key change never drops a lease that still counts. The
 * cap is the verified lease's max_accounts, else 1; the `max_accounts` column is never read. No
 * usable MAGNET_LICENSE_SERVER_URL means cap 1.
 *
 * The result is cached for at most {@link LEASE_CAP_CACHE_MS} and never past the lease's
 * expires_at; {@link LeaseCapResolver.invalidate} drops it on a lease change in this process, and
 * every other replica sees a change once its own cache expires. A database error is never cached:
 * {@link LeaseCapResolver.cap} answers 1 for that one decision, while
 * {@link LeaseCapResolver.verifiedCap} answers undefined so nobody is suspended over an outage.
 */
import { countingLease } from './held-lease.js';
import { UNLICENSED_ACCOUNT_CAP, lastServerSeconds, readLicenseContext } from './license-status.js';
import type { LicenseDeps } from './license-status.js';

/** Longest time a verified cap is reused. */
export const LEASE_CAP_CACHE_MS = 60_000;

const MS_PER_SECOND = 1000;

/** The verified cap, with its cache lifetime. */
interface Resolved {
  cap: number;
  /** Epoch ms after which the cap must be resolved again. */
  until: number;
}

/** Resolves the verified cap, cached. */
export interface LeaseCapResolver {
  /** The cap for a registry call: the verified cap, or 1 on an internal error. Never throws. */
  cap(): Promise<number>;
  /** The verified cap, or undefined when it could not be read (never a fallback). Never throws. */
  verifiedCap(): Promise<number | undefined>;
  /** Drop the cached cap (a lease change, a key change). */
  invalidate(): void;
  /** Called with every freshly resolved cap; the lease loop applies a changed cap. */
  onResolved(fn: ((cap: number) => void) | undefined): void;
}

/** The Postgres error code of `err` as a log field, or nothing. Never the message. */
const codeOf = (err: unknown): { code?: string } => {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? { code } : {};
};

/**
 * Read and verify the stored lease once.
 * @param deps - pool, key, URL, clock and the test-only key map.
 * @returns the cap and how long it may be reused.
 */
async function resolve(deps: LicenseDeps): Promise<Resolved> {
  const now = (deps.now ?? Date.now)();
  const ctx = await readLicenseContext(deps);
  const until = now + LEASE_CAP_CACHE_MS;
  if (ctx.endpoint === undefined) return { cap: UNLICENSED_ACCOUNT_CAP, until };
  const lease = await countingLease(
    ctx.row?.responseJws,
    {
      instanceId: ctx.instanceId,
      nowSeconds: Math.floor(now / MS_PER_SECOND),
      lastServerTimeSeconds: lastServerSeconds(ctx.row),
    },
    { publicKeys: deps.licensePublicKeys },
  );
  if (lease === null) return { cap: UNLICENSED_ACCOUNT_CAP, until };
  return { cap: lease.maxAccounts, until: Math.min(until, lease.expiresAt * MS_PER_SECOND) };
}

class CachedLeaseCap implements LeaseCapResolver {
  private cached: Resolved | undefined;
  private inflight: Promise<Resolved> | undefined;
  /** Bumped by every invalidation; a read started before it is not cached. */
  private generation = 0;
  private observer: ((cap: number) => void) | undefined;

  constructor(private readonly deps: LicenseDeps) {}

  async verifiedCap(): Promise<number | undefined> {
    const hit = this.cached;
    if (hit !== undefined && hit.until > (this.deps.now ?? Date.now)()) return hit.cap;
    try {
      return (await (this.inflight ?? this.load())).cap;
    } catch (err) {
      const event = { event: 'license.cap_unreadable', ...codeOf(err) };
      this.deps.logger?.warn(event, 'account cap unreadable');
      return undefined;
    }
  }

  async cap(): Promise<number> {
    return (await this.verifiedCap()) ?? UNLICENSED_ACCOUNT_CAP;
  }

  invalidate(): void {
    this.cached = undefined;
    this.inflight = undefined;
    this.generation += 1;
  }

  onResolved(fn: ((cap: number) => void) | undefined): void {
    this.observer = fn;
  }

  private load(): Promise<Resolved> {
    const generation = this.generation;
    const call = resolve(this.deps).then((r) => {
      if (generation === this.generation) this.cached = r;
      this.observer?.(r.cap);
      return r;
    });
    this.inflight = call;
    return call.finally(() => {
      if (this.inflight === call) this.inflight = undefined;
    });
  }
}

/**
 * Create the resolver.
 * @param deps - pool, key, URL, clock, logger and the test-only key map.
 */
export function createLeaseCapResolver(deps: LicenseDeps): LeaseCapResolver {
  return new CachedLeaseCap(deps);
}
