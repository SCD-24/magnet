import type { createLogger } from '@magnet/service-kit';
import type pg from 'pg';
import type { ListedConnector } from './listed-connectors.js';
import { refreshServer } from './mcp-refresh.js';
import { repinStaleListed } from './mcp-repin-listed.js';
import type { McpIntrospector } from './mcp-introspector.js';

/** Most servers one sweep refreshes; the rest are picked up by the next sweep. */
export const REFRESH_BATCH_SIZE = 50;

/** Longest one server's refresh may take before the sweep gives up on it and moves on. */
export const REFRESH_TIMEOUT_MS = 60_000;

/** Most servers one sweep refreshes at the same time. */
export const REFRESH_CONCURRENCY = 4;

/** A server whose last refresh is missing or older than the cutoff. */
export interface DueServer {
  id: string;
  owner_id: string;
}

/** Inputs of the refresh loop; `listDue` and `refresh` are the database and network edges. */
export interface RefreshLoopDeps {
  /** Pause between sweeps in ms; 0 keeps the loop off. */
  intervalMs: number;
  /** Per-server refresh timeout in ms; defaults to REFRESH_TIMEOUT_MS. */
  refreshTimeoutMs?: number;
  /** Servers refreshed at once; defaults to REFRESH_CONCURRENCY. */
  concurrency?: number;
  listDue(dueBefore: Date, limit: number): Promise<DueServer[]>;
  refresh(userId: string, serverId: string): Promise<unknown>;
  /** Re-pin up to `limit` listed servers whose pinned revision is stale; absent = no listed connectors. */
  repinListed?(limit: number): Promise<unknown>;
  logger: Pick<ReturnType<typeof createLogger>, 'info' | 'warn' | 'error'>;
}

/** Handle of a started loop. */
export interface RefreshLoop {
  /** Stop scheduling and wait for the running sweep to end. */
  close(): Promise<void>;
}

const NOOP_LOOP: RefreshLoop = { close: () => Promise.resolve() };

/** Build the loop's database and network edges over the pool and introspector. */
export function refreshEdges(
  pool: pg.Pool,
  introspect: McpIntrospector,
  connectors: readonly ListedConnector[] = [],
  logger?: RefreshLoopDeps['logger'],
): Pick<RefreshLoopDeps, 'listDue' | 'refresh' | 'repinListed'> {
  return {
    async listDue(dueBefore, limit) {
      const res = await pool.query<DueServer>(
        'SELECT id, owner_id FROM tools.list_mcp_servers_due($1, $2)',
        [dueBefore, limit],
      );
      return res.rows;
    },
    refresh: (userId, serverId) => refreshServer(pool, introspect, userId, serverId),
    ...(connectors.length === 0 || logger === undefined
      ? {}
      : { repinListed: (limit) => repinStaleListed(pool, connectors, logger, limit) }),
  };
}

/**
 * Reject after `ms` if `work` has not settled. The timer is always cleared; `work` keeps running
 * (there is no abort signal) and its late outcome is swallowed so it cannot go unhandled.
 */
function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`mcp server refresh timed out after ${ms}ms`)), ms);
  });
  work.catch(() => undefined);
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
}

async function refreshOne(deps: RefreshLoopDeps, server: DueServer): Promise<void> {
  try {
    const work = Promise.resolve().then(() => deps.refresh(server.owner_id, server.id));
    await withTimeout(work, deps.refreshTimeoutMs ?? REFRESH_TIMEOUT_MS);
  } catch (err) {
    deps.logger.warn({ serverId: server.id, err }, 'mcp server refresh failed');
  }
}

/** Refresh `servers` with at most `deps.concurrency` in flight; `refreshOne` never rejects. */
async function refreshAll(deps: RefreshLoopDeps, servers: readonly DueServer[]): Promise<void> {
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < servers.length) await refreshOne(deps, servers[next++] as DueServer);
  };
  const width = Math.max(1, Math.min(deps.concurrency ?? REFRESH_CONCURRENCY, servers.length));
  await Promise.all(Array.from({ length: width }, worker));
}

async function refreshPass(deps: RefreshLoopDeps): Promise<void> {
  try {
    const dueBefore = new Date(Date.now() - deps.intervalMs);
    const servers = await deps.listDue(dueBefore, REFRESH_BATCH_SIZE);
    await refreshAll(deps, servers);
    deps.logger.info({ count: servers.length }, 'mcp refresh sweep done');
  } catch (err) {
    deps.logger.error({ err }, 'mcp refresh sweep failed');
  }
}

async function repinPass(deps: RefreshLoopDeps): Promise<void> {
  try {
    await deps.repinListed?.(REFRESH_BATCH_SIZE);
  } catch (err) {
    deps.logger.error({ err }, 'listed re-pin pass failed');
  }
}

async function sweep(deps: RefreshLoopDeps): Promise<void> {
  await refreshPass(deps);
  await repinPass(deps);
}

/**
 * Start the periodic refresh of due MCP servers and the re-pin of stale listed ones. Sweeps never overlap (the next one is scheduled
 * after the previous ends); one failing server does not stop the others.
 */
export function startRefreshLoop(deps: RefreshLoopDeps): RefreshLoop {
  if (deps.intervalMs <= 0) return NOOP_LOOP;
  let timer: NodeJS.Timeout | undefined;
  let running: Promise<void> = Promise.resolve();
  let stopped = false;
  const schedule = (): void => {
    if (stopped) return;
    timer = setTimeout(() => {
      running = sweep(deps).then(schedule);
    }, deps.intervalMs);
  };
  schedule();
  return {
    async close() {
      stopped = true;
      clearTimeout(timer);
      await running;
    },
  };
}
