import { countingLease } from './held-lease.js';
import { UNLICENSED_ACCOUNT_CAP, lastServerSeconds, readLicenseContext } from './license-status.js';
import type { LicenseDeps } from './license-status.js';

export const LEASE_CAP_CACHE_MS = 60_000;

const MS_PER_SECOND = 1000;

interface Resolved {
  cap: number;
  until: number;
}

export interface LeaseCapResolver {
  cap(): Promise<number>;
  verifiedCap(): Promise<number | undefined>;
  invalidate(): void;
  onResolved(fn: ((cap: number) => void) | undefined): void;
}

const codeOf = (err: unknown): { code?: string } => {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? { code } : {};
};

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

export function createLeaseCapResolver(deps: LicenseDeps): LeaseCapResolver {
  return new CachedLeaseCap(deps);
}
