import type { Client } from '@connectrpc/connect';
import type { AgentAdmin, UserDirectory } from '@magnet/guard-proto';

/** What EnsureUser answers: userId, username, defaultAgentId, created and status. */
export type EnsuredUser = Awaited<ReturnType<Client<typeof UserDirectory>['ensureUser']>>;

/** How long an EnsureUser answer is reused, in milliseconds. */
export const USER_CACHE_TTL_MS = 30_000;
/** Most identities held at once; the oldest entry is evicted first. */
export const USER_CACHE_MAX_ENTRIES = 1000;
/**
 * The only status that is cached, so pending, rejected and suspended callers reach EnsureUser on
 * every request and see an approval at once. One transition leaves `approved`: the account cap
 * suspends accounts (registry.apply_account_cap, db/migrations/0250_account_cap.sql). The process
 * that applies it calls {@link UserCache.clear}; any other replica may serve its cached
 * `approved` answer for up to {@link USER_CACHE_TTL_MS}. A change that adds another such
 * transition (ban, delete) must invalidate the user's entry or bypass this cache.
 */
const CACHED_STATUS = 'approved';

/** Short-lived per-identity cache of EnsureUser answers. */
export interface UserCache {
  /**
   * The cached answer for `key`, or the result of `load`; concurrent misses share one call. A
   * failed call is never cached.
   * @param key - {@link identityKey} of the verified token.
   * @param load - the EnsureUser call.
   */
  get(key: string, load: () => Promise<EnsuredUser>): Promise<EnsuredUser>;
  /**
   * Drop every entry of `userId` and every call in flight, so the next request reads afresh.
   * @param userId - the user whose default agent may have changed.
   */
  invalidateUser(userId: string): void;
  /**
   * Drop every entry and every call in flight; call it after accounts were suspended.
   */
  clear(): void;
}

/** Options of {@link createUserCache}; the defaults are the named constants and Date.now. */
export interface UserCacheOptions {
  ttlMs?: number | undefined;
  maxEntries?: number | undefined;
  now?: (() => number) | undefined;
}

interface Entry {
  user: EnsuredUser;
  expiresAt: number;
}

/**
 * Cache key of a verified identity: the OIDC issuer and subject, encoded unambiguously.
 * @param issuer - token issuer.
 * @param subject - token subject.
 */
export function identityKey(issuer: string, subject: string): string {
  return JSON.stringify([issuer, subject]);
}

class MemoryUserCache implements UserCache {
  private readonly entries = new Map<string, Entry>();
  private readonly inflight = new Map<string, Promise<EnsuredUser>>();
  /** Bumped by every invalidation; a call started before it is not cached. */
  private generation = 0;

  constructor(
    private readonly ttlMs: number,
    private readonly maxEntries: number,
    private readonly now: () => number,
  ) {}

  get(key: string, load: () => Promise<EnsuredUser>): Promise<EnsuredUser> {
    const hit = this.entries.get(key);
    if (hit !== undefined && hit.expiresAt > this.now()) return Promise.resolve(hit.user);
    if (hit !== undefined) this.entries.delete(key);
    return this.inflight.get(key) ?? this.start(key, load);
  }

  invalidateUser(userId: string): void {
    for (const [key, entry] of this.entries) {
      if (entry.user.userId === userId) this.entries.delete(key);
    }
    this.dropInflight();
  }

  clear(): void {
    this.entries.clear();
    this.dropInflight();
  }

  private dropInflight(): void {
    this.inflight.clear();
    this.generation += 1;
  }

  private start(key: string, load: () => Promise<EnsuredUser>): Promise<EnsuredUser> {
    const generation = this.generation;
    const call: Promise<EnsuredUser> = Promise.resolve()
      .then(load)
      .then(
        (user) => {
          this.settle(key, call);
          if (generation === this.generation) this.store(key, user);
          return user;
        },
        (err: unknown) => {
          this.settle(key, call);
          throw err;
        },
      );
    this.inflight.set(key, call);
    return call;
  }

  private settle(key: string, call: Promise<EnsuredUser>): void {
    if (this.inflight.get(key) === call) this.inflight.delete(key);
  }

  private store(key: string, user: EnsuredUser): void {
    if (user.status !== CACHED_STATUS) return;
    this.entries.delete(key);
    if (this.entries.size >= this.maxEntries) {
      const oldest = this.entries.keys().next();
      if (oldest.done !== true) this.entries.delete(oldest.value);
    }
    this.entries.set(key, { user, expiresAt: this.now() + this.ttlMs });
  }
}

/**
 * Create an in-process EnsureUser cache.
 * @param opts - TTL, size bound and clock (tests).
 */
export function createUserCache(opts: UserCacheOptions = {}): UserCache {
  return new MemoryUserCache(
    opts.ttlMs ?? USER_CACHE_TTL_MS,
    opts.maxEntries ?? USER_CACHE_MAX_ENTRIES,
    opts.now ?? Date.now,
  );
}

/**
 * Wrap the AgentAdmin client so the calls that can change a user's default agent (SetDefaultAgent,
 * and CreateAgent, which makes a user's first agent their default) drop that user's cache entry
 * once the call returns or fails, before the route answers.
 * @param admin - the AgentAdmin client.
 * @param cache - the cache to invalidate.
 */
export function invalidatingAgentAdmin(
  admin: Client<typeof AgentAdmin>,
  cache: Pick<UserCache, 'invalidateUser'>,
): Client<typeof AgentAdmin> {
  return {
    ...admin,
    createAgent: async (req, opts) => {
      try {
        return await admin.createAgent(req, opts);
      } finally {
        cache.invalidateUser(req.userId ?? '');
      }
    },
    setDefaultAgent: async (req, opts) => {
      try {
        return await admin.setDefaultAgent(req, opts);
      } finally {
        cache.invalidateUser(req.userId ?? '');
      }
    },
  };
}
