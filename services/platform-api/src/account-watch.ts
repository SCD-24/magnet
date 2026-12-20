import type { Client } from '@connectrpc/connect';
import type { UserDirectory } from '@magnet/guard-proto';
import type { createLogger } from '@magnet/service-kit';
import { AccountGateError, assertAccountApproved } from './account-gate.js';
import type { AccountGateCode } from './account-gate.js';
import { ensureUserRequest } from './stream-auth.js';
import type { TokenIdentity } from './stream-auth.js';
import { USER_CACHE_TTL_MS } from './user-cache.js';

export const ACCOUNT_RECHECK_MS = USER_CACHE_TTL_MS;

export type AccountCloser = (code: AccountGateCode) => void;

export interface AccountWatchDeps {
  userDirectory: Client<typeof UserDirectory>;
  logger: ReturnType<typeof createLogger>;
  intervalMs?: number | undefined;
}

interface Watched {
  identity: TokenIdentity;
  closers: Set<AccountCloser>;
}

export class AccountWatch {
  private readonly users = new Map<string, Watched>();
  private readonly timer: NodeJS.Timeout;
  private checking = false;

  constructor(
    private readonly deps: AccountWatchDeps,
    private readonly failEvent: string,
  ) {
    this.timer = setInterval(() => void this.tick(), deps.intervalMs ?? ACCOUNT_RECHECK_MS);
    this.timer.unref();
  }

  watch(userId: string, identity: TokenIdentity, close: AccountCloser): () => void {
    const entry = this.users.get(userId) ?? { identity, closers: new Set<AccountCloser>() };
    entry.identity = identity;
    entry.closers.add(close);
    this.users.set(userId, entry);
    return () => {
      entry.closers.delete(close);
      if (entry.closers.size === 0 && this.users.get(userId) === entry) this.users.delete(userId);
    };
  }

  stop(): void {
    clearInterval(this.timer);
    this.users.clear();
  }

  private async tick(): Promise<void> {
    if (this.checking) return;
    this.checking = true;
    try {
      await Promise.all([...this.users].map(([userId, entry]) => this.check(userId, entry)));
    } finally {
      this.checking = false;
    }
  }

  private async check(userId: string, entry: Watched): Promise<void> {
    const { identity } = entry;
    try {
      const user = await ensureUserRequest(this.deps.userDirectory, identity);
      assertAccountApproved(user.status);
    } catch (err) {
      if (err instanceof AccountGateError) return this.closeAll(userId, entry, err.code);
      const msg = err instanceof Error ? err.message : String(err);
      this.deps.logger.warn({ event: this.failEvent, err: msg }, 'account re-check failed');
    }
  }

  private closeAll(userId: string, entry: Watched, code: AccountGateCode): void {
    if (this.users.get(userId) === entry) this.users.delete(userId);
    for (const close of [...entry.closers]) close(code);
    entry.closers.clear();
  }
}
