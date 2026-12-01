import { createPool } from '@magnet/db';
import { AgentAdmin } from '@magnet/guard-proto';
import {
  checkPeerUrls,
  createGrpcClient,
  createLogger,
  loadConfig,
  readGrpcTls,
  runAsMain,
  startHealthServer,
  temporalConnectOptions,
} from '@magnet/service-kit';
import type { HealthServer, Logger } from '@magnet/service-kit';
import { dataConverterOption, temporalClientDataConverter } from '@magnet/service-kit/temporal';
import { Client, Connection } from '@temporalio/client';
import { configSchema } from './config.js';
import type { Config } from './config.js';
import { sweepUnstarted } from './fire.js';
import type { FireDeps } from './fire.js';
import { createLoop, cronTick, eventDrain } from './loops.js';
import type { Loop } from './loops.js';
import { syncTriggers } from './sync.js';

const SERVICE_NAME = 'task-scheduler';

/** Handle to the running scheduler. */
export interface Running {
  /** HTTP health port. */
  port: number;
  close(): Promise<void>;
}

type Configured = Config & { DATABASE_URL: string; REGISTRY_URL: string; TEMPORAL_ADDRESS: string };

function isConfigured(config: Config): config is Configured {
  return (
    config.DATABASE_URL !== undefined &&
    config.REGISTRY_URL !== undefined &&
    config.TEMPORAL_ADDRESS !== undefined
  );
}

function registryClient(config: Configured) {
  const tls = readGrpcTls(config);
  return createGrpcClient(AgentAdmin, {
    baseUrl: config.REGISTRY_URL,
    ...(tls === undefined ? {} : { tls }),
  });
}

function buildLoops(
  config: Configured,
  deps: FireDeps,
  registry: ReturnType<typeof registryClient>,
): Loop[] {
  const { logger, pool } = deps;
  // The event drain waits for the first complete sync so its cursor never passes events
  // while the trigger table is unpopulated. The sweep is independent of sync success.
  let synced = false;
  const sync = async (): Promise<void> => {
    const result = await syncTriggers({ pool, registry, logger });
    if (result.failed === 0) synced = true;
  };
  const drain = async (): Promise<void> => {
    if (synced) await eventDrain(deps);
  };
  return [
    createLoop('sync', config.TRIGGER_SYNC_INTERVAL_MS, sync, logger),
    createLoop('sweep', config.TRIGGER_SYNC_INTERVAL_MS, () => sweepUnstarted(deps), logger),
    createLoop('cron', config.CRON_TICK_MS, () => cronTick(deps), logger),
    createLoop('events', config.EVENT_POLL_MS, drain, logger),
  ];
}

/** Build the shutdown function: stop loops first, then release Temporal, pool and health. */
function closer(
  loops: Loop[],
  connection: Connection,
  pool: ReturnType<typeof createPool>,
  health: HealthServer,
): () => Promise<void> {
  return async () => {
    await Promise.all(loops.map((loop) => loop.stop()));
    await connection.close();
    await pool.end();
    await health.close();
  };
}

function fireDeps(
  config: Configured,
  base: Pick<FireDeps, 'pool' | 'temporal' | 'logger'>,
): FireDeps {
  return {
    ...base,
    startSweepGraceMs: config.START_SWEEP_GRACE_MS,
    routineMaxRunsPerDay: config.ROUTINE_MAX_RUNS_PER_DAY,
    userRoutineMaxRunsPerDay: config.USER_ROUTINE_MAX_RUNS_PER_DAY,
  };
}

/** The Temporal client with the payload codec; it counts plaintext payloads it decodes (#946 step 2). */
function temporalClient(config: Configured, connection: Connection, logger: Logger): Client {
  return new Client({
    connection,
    namespace: config.TEMPORAL_NAMESPACE,
    ...dataConverterOption(
      temporalClientDataConverter(config, { observe: { logger, service: 'task-scheduler' } }),
    ),
  });
}

async function startScheduler(
  config: Configured,
  logger: Logger,
  health: HealthServer,
): Promise<Running> {
  const pool = createPool(config.DATABASE_URL);
  let connection: Connection | undefined;
  try {
    connection = await Connection.connect(temporalConnectOptions(config));
    const temporal = temporalClient(config, connection, logger);
    const deps = fireDeps(config, { pool, temporal, logger });
    const loops = buildLoops(config, deps, registryClient(config));
    for (const loop of loops) loop.start();
    return { port: health.port, close: closer(loops, connection, pool, health) };
  } catch (error) {
    // Release everything opened so far; the original error is what matters.
    await connection?.close();
    await pool.end();
    await health.close();
    throw error;
  }
}

/**
 * Start task-scheduler: the health server, plus the sync, cron, event and sweep loops
 * when DATABASE_URL, REGISTRY_URL and TEMPORAL_ADDRESS are configured.
 * @param config - parsed service configuration.
 * @returns the running scheduler handle.
 * @throws Error when DATABASE_URL is unset and NODE_ENV is production.
 */
export async function start(config: Config): Promise<Running> {
  if (config.DATABASE_URL === undefined && config.NODE_ENV === 'production') {
    throw new Error('DATABASE_URL is required when NODE_ENV is production');
  }
  const logger = createLogger(SERVICE_NAME, config.LOG_LEVEL);
  if (isConfigured(config)) checkPeerUrls({ REGISTRY_URL: config.REGISTRY_URL }, logger);
  const health = await startHealthServer({ service: SERVICE_NAME, port: config.PORT, logger });
  if (!isConfigured(config)) {
    logger.warn('DATABASE_URL, REGISTRY_URL or TEMPORAL_ADDRESS not set; scheduling disabled');
    return health;
  }
  return startScheduler(config, logger, health);
}

await runAsMain(import.meta.url, () => start(loadConfig(configSchema)));
