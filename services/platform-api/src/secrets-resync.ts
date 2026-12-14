/**
 * Writes again the Vault host index of every host that migration 0337 (#45 W8, "no ticks = no
 * agents") ticked agents on. The migration cannot reach Vault, so it queued each changed host in
 * `runtime.user_secret_host_resync`; this loop sends the host's full route list to the model gateway
 * with a fresh generation, in the same transaction that deletes the queue row. Until a host is
 * written, the egress proxy reads the old index, whose routes list no agent: it serves nobody, so a
 * late write is never a window of too much access.
 *
 * A failed host stays queued, but goes to the back of the queue (its `queued_at` is set to now), so a
 * host that keeps failing cannot hold the front of a batch and starve the hosts behind it: the queue
 * is read oldest first, so every host gets its turn within a few ticks. A failure is logged with the
 * Postgres code or the gateway refusal only, never a message, a value or a route. Nothing here runs
 * on the request path.
 */
import { withUserContext } from '@magnet/db';
import type { Client } from '@connectrpc/connect';
import type { UserSecrets } from '@magnet/guard-proto';
import type { UserSecretRow } from '@magnet/db';
import type { Logger } from '@magnet/service-kit';
import type pg from 'pg';
import { GatewayFailure, putHostRoutes } from './secrets-gateway.js';
import { hostWrite } from './secrets-store.js';

/** How often the queue is read. */
const TICK_MS = 30_000;
/** Hosts written per tick; the rest wait for the next one. */
const BATCH = 50;

const PENDING_SQL = 'SELECT user_id, host FROM runtime.user_secret_resync_pending($1)';
const DONE_SQL = 'DELETE FROM runtime.user_secret_host_resync WHERE user_id = $1 AND host = $2';
const DEFER_SQL =
  'UPDATE runtime.user_secret_host_resync SET queued_at = now() WHERE user_id = $1 AND host = $2';

/** One queued host. */
export interface QueuedHost {
  user_id: string;
  host: string;
}

/** Handle to the loop. */
export interface SecretsResync {
  stop(): Promise<void>;
}

/** The queued hosts, oldest first, across tenants (the definer function of 0337). */
export async function queuedHosts(pool: pg.Pool, limit = BATCH): Promise<QueuedHost[]> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SET LOCAL ROLE platform_api_secrets');
    const { rows } = await client.query<QueuedHost>(PENDING_SQL, [limit]);
    await client.query('COMMIT');
    return rows;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Write one host again: its set secrets as routes, a fresh generation, then the queue row goes.
 * Under the host's advisory lock, like every other write of a host, so it cannot undo a change that
 * lands at the same time. A gateway failure rolls the transaction back and the row stays.
 */
export function resyncHost(
  pool: pg.Pool,
  grpc: Client<typeof UserSecrets>,
  queued: QueuedHost,
): Promise<void> {
  return withUserContext(pool, queued.user_id, async (client) => {
    await client.query('SET LOCAL ROLE platform_api_secrets');
    // `hostWrite` reads only the user and host of the row; no secret has this id, so every set secret routes.
    const at = { user_id: queued.user_id, host: queued.host, id: '' } as UserSecretRow;
    const write = await hostWrite(client, at, true);
    await putHostRoutes(grpc, { userId: queued.user_id, host: queued.host }, write);
    await client.query(DONE_SQL, [queued.user_id, queued.host]);
  });
}

/**
 * Move a failed host to the back of the queue, so the hosts queued after it are read before it
 * is tried again. A separate transaction: the host's own one rolled back.
 */
export function deferHost(pool: pg.Pool, queued: QueuedHost): Promise<void> {
  return withUserContext(pool, queued.user_id, async (client) => {
    await client.query('SET LOCAL ROLE platform_api_secrets');
    await client.query(DEFER_SQL, [queued.user_id, queued.host]);
  });
}

/** What a failure may say in a log: the refusal of the gateway or the Postgres code. */
function reasonOf(err: unknown): { reason?: string; pgCode?: string } {
  if (err instanceof GatewayFailure) return { reason: err.refusal };
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? { pgCode: code } : {};
}

/**
 * One pass over the queue: the oldest `limit` hosts, each written or, when it fails, moved to the
 * back of the queue. Stops between hosts once `shouldStop()` becomes true so shutdown stays bounded.
 * @param limit - hosts read in this pass; tests lower it.
 * @param shouldStop - checked before each host; stops the pass early on shutdown.
 * @returns the number of hosts written.
 */
export async function resyncTick(
  pool: pg.Pool,
  grpc: Client<typeof UserSecrets>,
  logger: Logger,
  limit = BATCH,
  shouldStop: () => boolean = () => false,
): Promise<number> {
  let written = 0;
  for (const queued of await queuedHosts(pool, limit)) {
    if (shouldStop()) break;
    try {
      await resyncHost(pool, grpc, queued);
      written += 1;
    } catch (err) {
      logger.warn({ event: 'secrets_resync.failed', ...reasonOf(err) }, 'host index not rewritten');
      await deferHost(pool, queued).catch((e: unknown) => {
        logger.warn(
          { event: 'secrets_resync.defer_failed', ...reasonOf(e) },
          'host not moved back',
        );
      });
    }
  }
  return written;
}

/**
 * Start the loop: a tick now, then one every {@link TICK_MS}. Never throws out of a tick.
 * @param o - the pool, the gateway client (undefined: no Vault, nothing to write) and the logger.
 */
export function startSecretsResync(o: {
  pool: pg.Pool;
  userSecrets: Client<typeof UserSecrets> | undefined;
  logger: Logger;
}): SecretsResync {
  const { pool, userSecrets: grpc, logger } = o;
  if (grpc === undefined) return { stop: () => Promise.resolve() };
  return runEvery(TICK_MS, (shouldStop) => safeTick(pool, grpc, logger, shouldStop));
}

/** One tick that never throws: a failed pass is logged and the next tick tries again. */
async function safeTick(
  pool: pg.Pool,
  grpc: Client<typeof UserSecrets>,
  logger: Logger,
  shouldStop: () => boolean,
): Promise<void> {
  try {
    const n = await resyncTick(pool, grpc, logger, BATCH, shouldStop);
    if (n > 0) logger.info({ event: 'secrets_resync.done', hosts: n }, 'host indexes rewritten');
  } catch (err) {
    logger.warn({ event: 'secrets_resync.tick_failed', ...reasonOf(err) }, 'resync tick failed');
  }
}

/** Run `tick` now and then `every` ms after each one ends; `stop` waits for the pass in flight. */
function runEvery(
  every: number,
  tick: (shouldStop: () => boolean) => Promise<void>,
): SecretsResync {
  const state: { stopped: boolean; timer?: NodeJS.Timeout; inFlight: Promise<void> } = {
    stopped: false,
    inFlight: Promise.resolve(),
  };
  const shouldStop = (): boolean => state.stopped;
  const schedule = (): void => {
    if (state.stopped) return;
    state.timer = setTimeout(() => {
      state.inFlight = tick(shouldStop).finally(schedule);
    }, every);
    state.timer.unref();
  };
  state.inFlight = tick(shouldStop).finally(schedule);
  return {
    stop: async () => {
      state.stopped = true;
      clearTimeout(state.timer);
      await state.inFlight;
    },
  };
}
