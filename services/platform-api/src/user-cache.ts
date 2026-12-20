import type { Client } from '@connectrpc/connect';
import type { AgentAdmin, UserDirectory } from '@magnet/guard-proto';

export type EnsuredUser = Awaited<ReturnType<Client<typeof UserDirectory>['ensureUser']>>;

export const USER_CACHE_TTL_MS = 30_000;
export const USER_CACHE_MAX_ENTRIES = 1000;
const CACHED_STATUS = 'approved';

export interface UserCache {
  get(key: string, load: () => Promise<EnsuredUser>): Promise<EnsuredUser>;
  invalidateUser(userId: string): void;
  clear(): void;
}

export interface UserCacheOptions {
  ttlMs?: number | undefined;
  maxEntries?: number | undefined;
  now?: (() => number) | undefined;
}

interface Entry {
  user: EnsuredUser;
  expiresAt: number;
}

export function identityKey(issuer: string, subject: string): string {
  return JSON.stringify([issuer, subject]);
}

class MemoryUserCache implements UserCache {
  private readonly entries = new Map<string, Entry>();
  private readonly inflight = new Map<string, Promise<EnsuredUser>>();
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

export function createUserCache(opts: UserCacheOptions = {}): UserCache {
  return new MemoryUserCache(
    opts.ttlMs ?? USER_CACHE_TTL_MS,
    opts.maxEntries ?? USER_CACHE_MAX_ENTRIES,
    opts.now ?? Date.now,
  );
}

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
