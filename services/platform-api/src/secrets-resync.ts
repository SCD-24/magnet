import { withUserContext } from '@magnet/db';
import type { Client } from '@connectrpc/connect';
import type { UserSecrets } from '@magnet/guard-proto';
import type { UserSecretRow } from '@magnet/db';
import type { Logger } from '@magnet/service-kit';
import type pg from 'pg';
import { GatewayFailure, putHostRoutes } from './secrets-gateway.js';
import { hostWrite } from './secrets-store.js';

const TICK_MS = 30_000;
const BATCH = 50;

const PENDING_SQL = 'SELECT user_id, host FROM runtime.user_secret_resync_pending($1)';
const DONE_SQL = 'DELETE FROM runtime.user_secret_host_resync WHERE user_id = $1 AND host = $2';
const DEFER_SQL =
  'UPDATE runtime.user_secret_host_resync SET queued_at = now() WHERE user_id = $1 AND host = $2';

export interface QueuedHost {
  user_id: string;
  host: string;
}

export interface SecretsResync {
  stop(): Promise<void>;
}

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

export function resyncHost(
  pool: pg.Pool,
  grpc: Client<typeof UserSecrets>,
  queued: QueuedHost,
): Promise<void> {
  return withUserContext(pool, queued.user_id, async (client) => {
    await client.query('SET LOCAL ROLE platform_api_secrets');
    const at = { user_id: queued.user_id, host: queued.host, id: '' } as UserSecretRow;
    const write = await hostWrite(client, at, true);
    await putHostRoutes(grpc, { userId: queued.user_id, host: queued.host }, write);
    await client.query(DONE_SQL, [queued.user_id, queued.host]);
  });
}

export function deferHost(pool: pg.Pool, queued: QueuedHost): Promise<void> {
  return withUserContext(pool, queued.user_id, async (client) => {
    await client.query('SET LOCAL ROLE platform_api_secrets');
    await client.query(DEFER_SQL, [queued.user_id, queued.host]);
  });
}

function reasonOf(err: unknown): { reason?: string; pgCode?: string } {
  if (err instanceof GatewayFailure) return { reason: err.refusal };
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? { pgCode: code } : {};
}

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

export function startSecretsResync(o: {
  pool: pg.Pool;
  userSecrets: Client<typeof UserSecrets> | undefined;
  logger: Logger;
}): SecretsResync {
  const { pool, userSecrets: grpc, logger } = o;
  if (grpc === undefined) return { stop: () => Promise.resolve() };
  return runEvery(TICK_MS, (shouldStop) => safeTick(pool, grpc, logger, shouldStop));
}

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
