// Per-agent X.509 SVIDs from spire-agent's Delegated Identity API. agent-worker is the authorized
// delegate (it attests as spiffe://magnet.local/agent-worker) and subscribes by the selector
// agent-runtime registers for each agent (magnet:agent:<ulid>); rotation arrives on the stream.
import { createClient } from '@connectrpc/connect';
import type { Transport } from '@connectrpc/connect';
import { createGrpcTransport } from '@connectrpc/connect-node';
import { DelegatedIdentity } from '@magnet/guard-proto';
import type { SubscribeToX509SVIDsResponse, X509SVIDWithKey } from '@magnet/guard-proto';
import { WORKER_FAILURE_TYPES } from '@magnet/runtime-contracts';
import type { Logger } from '@magnet/service-kit';
import { ApplicationFailure } from '@temporalio/activity';
import { X509Certificate, createPrivateKey } from 'node:crypto';
import { connect } from 'node:net';
import { MAX_CACHED_GUARD_CLIENTS } from './client.js';

/** Selector type agent-runtime registers agent entries under (value `agent:<ulid>`). */
export const AGENT_SELECTOR_TYPE = 'magnet';
/** SPIFFE trust domain of agent SVIDs. */
export const AGENT_TRUST_DOMAIN = 'magnet.local';
/** Upper bound to wait for an agent's first SVID (spire-agent syncs new entries every 5 s). */
export const SVID_WAIT_TIMEOUT_MS = 15_000;
/** First reconnect delay after the stream fails or ends. */
export const RECONNECT_INITIAL_MS = 500;
/** Reconnect delay cap. */
export const RECONNECT_MAX_MS = 30_000;
/** Multiplier applied to the reconnect delay after each failed attempt. */
const RECONNECT_BACKOFF_FACTOR = 2;
/** Authority sent over the unix socket; spire-agent ignores it. */
const UNIX_SOCKET_BASE_URL = 'http://localhost';
/** expiresAt of an SVID message that carries none (proto3 default). */
const UNKNOWN_EXPIRY = 0n;

/** An agent's current SVID as PEM, ready for the mTLS client. */
export interface AgentSvid {
  /** Leaf first, then intermediates. */
  cert: string;
  /** PKCS#8 private key. Never log it. */
  key: string;
  spiffeId: string;
  /** Unix seconds. */
  expiresAt: bigint;
}

/** Source of per-agent SVIDs. */
export interface SvidSource {
  /** The agent's current SVID; waits a bounded time for the first one. */
  svidFor(agentId: string): Promise<AgentSvid>;
  /** Cancel every subscription. */
  close(): void;
}

/** Options for {@link createSpireSvidSource}. */
export interface SpireSvidSourceOptions {
  /** Delegated Identity API transport, e.g. {@link spireAdminTransport}. */
  transport: Transport;
  logger: Logger;
  waitTimeoutMs?: number;
  reconnectInitialMs?: number;
  reconnectMaxMs?: number;
  maxSubscriptions?: number;
}

interface Subscription {
  current?: AgentSvid;
  waiters: Set<() => void>;
  abort: AbortController;
}

type Rpc = ReturnType<typeof createClient<typeof DelegatedIdentity>>;

/**
 * gRPC (h2c) transport to spire-agent's admin socket.
 * @param socketPath - unix socket path (SPIRE_AGENT_ADMIN_SOCKET).
 * @returns the transport.
 */
export function spireAdminTransport(socketPath: string): Transport {
  return createGrpcTransport({
    baseUrl: UNIX_SOCKET_BASE_URL,
    nodeOptions: { createConnection: () => connect(socketPath) },
  });
}

/**
 * Convert a streamed SVID (DER chain + PKCS#8 DER key) to PEM.
 * @param svid - one entry of a SubscribeToX509SVIDs response.
 * @returns the PEM SVID.
 */
export function toAgentSvid(svid: X509SVIDWithKey): AgentSvid {
  const x509 = svid.x509Svid;
  const cert = (x509?.certChain ?? []).map((der) => new X509Certificate(der).toString()).join('');
  const key = createPrivateKey({ key: Buffer.from(svid.x509SvidKey), format: 'der', type: 'pkcs8' })
    .export({ format: 'pem', type: 'pkcs8' })
    .toString();
  const id = x509?.id;
  const spiffeId = `spiffe://${id?.trustDomain ?? ''}${id?.path ?? ''}`;
  return { cert, key, spiffeId, expiresAt: x509?.expiresAt ?? UNKNOWN_EXPIRY };
}

function missingSvid(agentId: string, waitMs: number): ApplicationFailure {
  return ApplicationFailure.nonRetryable(
    `Guard SVID for agent ${agentId} was not issued by SPIRE within ${waitMs} ms`,
    WORKER_FAILURE_TYPES.missingAgentSvid,
  );
}

function expectedSpiffeId(agentId: string): string {
  return `spiffe://${AGENT_TRUST_DOMAIN}/agent/${agentId}`;
}

/** Apply one stream message: cache the agent's SVID (or clear it) and wake waiters. */
function applyResponse(
  sub: Subscription,
  agentId: string,
  res: SubscribeToX509SVIDsResponse,
  logger: Logger,
): void {
  const want = expectedSpiffeId(agentId);
  const match = res.x509Svids.map(toAgentSvid).find((s) => s.spiffeId === want);
  sub.current = match;
  if (match === undefined) {
    logger.warn({ event: 'spire.svid.none', agentId, received: res.x509Svids.length });
    return;
  }
  logger.info({ event: 'spire.svid.updated', agentId, expiresAt: String(match.expiresAt) });
  for (const wake of [...sub.waiters]) wake();
}

/** Sleep that ends early (without error) when the signal aborts. */
function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done, { once: true });
    function done(): void {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    }
  });
}

/** One subscription attempt; resolves when the stream ends or fails. */
async function streamOnce(
  rpc: Rpc,
  sub: Subscription,
  agentId: string,
  logger: Logger,
  onMessage: () => void,
): Promise<void> {
  const { signal } = sub.abort;
  const selectors = [{ type: AGENT_SELECTOR_TYPE, value: `agent:${agentId}` }];
  try {
    for await (const res of rpc.subscribeToX509SVIDs({ selectors }, { signal })) {
      applyResponse(sub, agentId, res, logger);
      onMessage();
    }
    if (!signal.aborted) logger.warn({ event: 'spire.svid.stream_ended', agentId });
  } catch (err) {
    if (signal.aborted) return;
    const error = err instanceof Error ? err.message : String(err);
    logger.warn({ event: 'spire.svid.stream_error', agentId, error });
  }
}

/** Keep the agent's subscription open, reconnecting with capped exponential backoff. */
async function subscribe(
  rpc: Rpc,
  sub: Subscription,
  agentId: string,
  o: SpireSvidSourceOptions,
): Promise<void> {
  const initial = o.reconnectInitialMs ?? RECONNECT_INITIAL_MS;
  const max = o.reconnectMaxMs ?? RECONNECT_MAX_MS;
  let delay = initial;
  while (!sub.abort.signal.aborted) {
    await streamOnce(rpc, sub, agentId, o.logger, () => (delay = initial));
    await pause(delay, sub.abort.signal);
    delay = Math.min(delay * RECONNECT_BACKOFF_FACTOR, max);
  }
}

/** Wait for the subscription's first SVID, rejecting after `waitMs`. */
function awaitSvid(sub: Subscription, agentId: string, waitMs: number): Promise<AgentSvid> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => settle(), waitMs);
    sub.waiters.add(settle);
    function settle(): void {
      clearTimeout(timer);
      sub.waiters.delete(settle);
      if (sub.current === undefined) reject(missingSvid(agentId, waitMs));
      else resolve(sub.current);
    }
  });
}

function stop(sub: Subscription): void {
  sub.abort.abort();
  for (const wake of [...sub.waiters]) wake();
}

/** Cancel and drop the least recently used subscription. */
function evictOldest(subs: Map<string, Subscription>): void {
  const [oldest] = subs.entries().next().value ?? [];
  if (oldest === undefined) return;
  stop(subs.get(oldest) as Subscription);
  subs.delete(oldest);
}

/**
 * SVID source over the Delegated Identity API: one stream per agent (bounded LRU), the latest
 * SVID cached, reconnecting on errors. Key material is never logged.
 * @param o - transport, logger and optional limits.
 * @returns the source.
 */
export function createSpireSvidSource(o: SpireSvidSourceOptions): SvidSource {
  const rpc = createClient(DelegatedIdentity, o.transport);
  const max = o.maxSubscriptions ?? MAX_CACHED_GUARD_CLIENTS;
  const waitMs = o.waitTimeoutMs ?? SVID_WAIT_TIMEOUT_MS;
  const subs = new Map<string, Subscription>();
  const subscription = (agentId: string): Subscription => {
    const hit = subs.get(agentId);
    if (hit !== undefined) subs.delete(agentId);
    const sub = hit ?? { waiters: new Set(), abort: new AbortController() };
    subs.set(agentId, sub);
    if (hit === undefined) void subscribe(rpc, sub, agentId, o);
    if (subs.size > max) evictOldest(subs);
    return sub;
  };
  return {
    svidFor: async (agentId) => {
      const sub = subscription(agentId);
      return sub.current ?? awaitSvid(sub, agentId, waitMs);
    },
    close: () => {
      for (const sub of subs.values()) stop(sub);
      subs.clear();
    },
  };
}
