import { CONTROL_GRANT_SECONDS } from './computer-view-store.js';
import type { LiveViewStore } from './computer-view-store.js';

/** The in-memory store of tests, with its state exposed. */
export type MemoryViewStore = LiveViewStore & {
  sessions: Map<string, string>;
  holders: Set<string>;
  /** Take-over grants by agent: owner and epoch-ms expiry (on the possibly faked `Date.now`). */
  grants: Map<string, { userId: string; until: number }>;
  fail: boolean;
};

/**
 * In-memory stand-in for the Postgres live-view store; sharing one across hubs models several
 * replicas.
 * @returns the store, whose `fail` flag makes ticket and session calls reject (database down).
 */
export function memoryViewStore(): MemoryViewStore {
  const redeemed = new Set<string>();
  const sessions = new Map<string, string>();
  const holders = new Set<string>();
  const grants = new Map<string, { userId: string; until: number }>();
  const grantUntil = (): number => Date.now() + CONTROL_GRANT_SECONDS * 1000;
  const ofAgent = (agentId: string): string[] =>
    [...sessions.entries()].filter(([, a]) => a === agentId).map(([id]) => id);
  const self: MemoryViewStore = {
    sessions,
    holders,
    grants,
    fail: false,
    claimInput: (_u, agentId, viewerId) => {
      for (const id of ofAgent(agentId)) {
        if (viewerId === undefined || id === viewerId) holders.add(id);
        else holders.delete(id);
      }
      return Promise.resolve();
    },
    releaseInput: (_u, agentId) => {
      for (const id of ofAgent(agentId)) holders.delete(id);
      return Promise.resolve();
    },
    holdsInput: (_u, id) => Promise.resolve(sessions.has(id) && holders.has(id)),
    adoptInput: (_u, agentId, id) => {
      if (ofAgent(agentId).some((o) => o !== id && holders.has(o))) return Promise.resolve(false);
      holders.add(id);
      return Promise.resolve(true);
    },
    openGrant: (userId, agentId) => {
      grants.set(agentId, { userId, until: grantUntil() });
      return Promise.resolve();
    },
    renewGrant: (userId, agentId) => {
      const g = grants.get(agentId);
      if (g?.userId !== userId || g.until < Date.now()) return Promise.resolve(false);
      g.until = grantUntil();
      return Promise.resolve(true);
    },
    endGrant: (_u, agentId) => {
      grants.delete(agentId);
      return Promise.resolve();
    },
    redeemTicket: (_u, nonce, exp, nowS) => {
      if (self.fail) return Promise.reject(new Error('db down'));
      if (exp <= nowS || redeemed.has(nonce)) return Promise.resolve(false);
      redeemed.add(nonce);
      return Promise.resolve(true);
    },
    openSession: (_u, agentId, id, max) => {
      if (self.fail) return Promise.reject(new Error('db down'));
      const live = ofAgent(agentId).filter((k) => k !== id).length;
      if (live >= max) return Promise.resolve(false);
      sessions.set(id, agentId);
      return Promise.resolve(true);
    },
    touchSession: (_u, id) => Promise.resolve(sessions.has(id)),
    closeSession: (_u, id) => {
      sessions.delete(id);
      holders.delete(id);
      return Promise.resolve();
    },
  };
  return self;
}
