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

export const AGENT_SELECTOR_TYPE = 'magnet';
export const AGENT_TRUST_DOMAIN = 'magnet.local';
export const SVID_WAIT_TIMEOUT_MS = 15_000;
export const RECONNECT_INITIAL_MS = 500;
export const RECONNECT_MAX_MS = 30_000;
const RECONNECT_BACKOFF_FACTOR = 2;
const UNIX_SOCKET_BASE_URL = 'http://localhost';
const UNKNOWN_EXPIRY = 0n;

export interface AgentSvid {
  cert: string;
  key: string;
  spiffeId: string;
  expiresAt: bigint;
}

export interface SvidSource {
  svidFor(agentId: string): Promise<AgentSvid>;
  close(): void;
}

export interface SpireSvidSourceOptions {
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

export function spireAdminTransport(socketPath: string): Transport {
  return createGrpcTransport({
    baseUrl: UNIX_SOCKET_BASE_URL,
    nodeOptions: { createConnection: () => connect(socketPath) },
  });
}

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

function evictOldest(subs: Map<string, Subscription>): void {
  const [oldest] = subs.entries().next().value ?? [];
  if (oldest === undefined) return;
  stop(subs.get(oldest) as Subscription);
  subs.delete(oldest);
}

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
