import type { Client } from '@connectrpc/connect';
import type { UserDirectory } from '@magnet/guard-proto';
import type { createLogger } from '@magnet/service-kit';
import { AccountGateError, assertAccountApproved } from './account-gate.js';
import type { AccountGateCode } from './account-gate.js';
import { ensureUserRequest } from './stream-auth.js';
import type { TokenIdentity } from './stream-auth.js';
import { USER_CACHE_TTL_MS } from './user-cache.js';

/**
 * How often open sockets have their account re-checked: the same window in which another
 * replica may still serve a cached `approved` answer (see {@link USER_CACHE_TTL_MS}).
 */
export const ACCOUNT_RECHECK_MS = USER_CACHE_TTL_MS;

/** Closes one open socket of an account that is no longer approved, with the gate's code. */
export type AccountCloser = (code: AccountGateCode) => void;

/** Dependencies of {@link AccountWatch}. */
export interface AccountWatchDeps {
  userDirectory: Client<typeof UserDirectory>;
  logger: ReturnType<typeof createLogger>;
  /** Override of {@link ACCOUNT_RECHECK_MS} (tests). */
  intervalMs?: number | undefined;
}

interface Watched {
  /** Identity of the user's newest socket; EnsureUser is called with it. */
  identity: TokenIdentity;
  closers: Set<AccountCloser>;
}

/**
 * Re-checks, every {@link ACCOUNT_RECHECK_MS}, the account of each user with an open socket:
 * one EnsureUser call per user per interval through the same gate as the connect path. A
 * definite non-approved answer closes all of that user's sockets; a failed lookup is logged and
 * retried on the next interval, so a registry outage never disconnects anyone.
 */
export class AccountWatch {
  private readonly users = new Map<string, Watched>();
  private readonly timer: NodeJS.Timeout;
  private checking = false;

  /**
   * @param deps - user directory, logger and optional interval; read on every check.
   * @param failEvent - log event of a failed re-check, e.g. `stream.recheck_failed`.
   */
  constructor(
    private readonly deps: AccountWatchDeps,
    private readonly failEvent: string,
  ) {
    this.timer = setInterval(() => void this.tick(), deps.intervalMs ?? ACCOUNT_RECHECK_MS);
    this.timer.unref();
  }

  /**
   * Watch one open socket of `userId`.
   * @param userId - the user the socket belongs to.
   * @param identity - the verified identity it connected with.
   * @param close - closes that socket.
   * @returns a function that stops watching it; call it when the socket closes.
   */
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

  /** Stop the timer and forget every socket. */
  stop(): void {
    clearInterval(this.timer);
    this.users.clear();
  }

  /** One pass over every watched user; a pass still running skips the next interval. */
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
