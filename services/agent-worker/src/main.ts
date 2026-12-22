import { NativeConnection, Worker } from '@temporalio/worker';
import { SHARED_BUCKET, createPool, createS3Store } from '@magnet/db';
import { ModelGateway } from '@magnet/guard-proto';
import { AGENT_WORKER_QUEUE } from '@magnet/runtime-contracts';
import {
  checkPeerUrls,
  createGrpcClient,
  createLogger,
  loadConfig,
  runAsMain,
  startHealthServer,
  temporalConnectOptions,
} from '@magnet/service-kit';
import type { GrpcTlsOptions, HealthServer, Logger } from '@magnet/service-kit';
import { dataConverterOption, temporalWorkerDataConverter } from '@magnet/service-kit/temporal';
import { readFileSync } from 'node:fs';
import type pg from 'pg';
import { createComputerClient } from './computer/client.js';
import type { ComputerClient } from './computer/client.js';
import { createBrainClient } from './brain/client.js';
import type { BrainClient } from './brain/client.js';
import { createRetrievalClient } from './memory/client.js';
import type { RetrievalClient } from './memory/client.js';
import { createRoutinesClient } from './routines/client.js';
import type { RoutinesClient } from './routines/client.js';
import { createAgentGuardClients, createSpireAgentGuardClients } from './guard/client.js';
import type { GuardClient } from './guard/client.js';
import { logGateModeUnread } from './guard/gate-mode.js';
import { createSpireSvidSource, spireAdminTransport } from './guard/spire-svids.js';
import { sharedFilesResultStore } from './activities/checkpoint.js';
import type { ResultStore } from './activities/checkpoint.js';
import type { DefaultBudget } from './activities/budget.js';
import { createActivities } from './activities/index.js';
import { configSchema } from './config.js';
import type { Config } from './config.js';

const SERVICE_NAME = 'agent-worker';

export interface Running {
  health: HealthServer;
  stop(): Promise<void>;
}

export type FatalHandler = (err: unknown) => void;

interface GuardResolver {
  resolve?: (agentId: string) => GuardClient;
  close(): void;
}

const noGuard: GuardResolver = { close: () => undefined };

function guardResolver(config: Config, logger: Logger): GuardResolver {
  const { GUARD_URL, GUARD_TLS_CA, GUARD_TLS_DIR, SPIRE_AGENT_ADMIN_SOCKET: socket } = config;
  if (!GUARD_URL || !GUARD_TLS_CA || (!GUARD_TLS_DIR && !socket)) return noGuard;
  const ca = readFileSync(GUARD_TLS_CA);
  if (socket) {
    const svids = createSpireSvidSource({ transport: spireAdminTransport(socket), logger });
    const resolve = createSpireAgentGuardClients({ url: GUARD_URL, ca, svids });
    return { resolve, close: () => svids.close() };
  }
  if (!GUARD_TLS_DIR) return noGuard;
  return {
    resolve: createAgentGuardClients({ url: GUARD_URL, ca, dir: GUARD_TLS_DIR }),
    close: noGuard.close,
  };
}

function nativeDevelopment(config: Config): { nativeDevelopment?: boolean } {
  return config.NATIVE_DEVELOPMENT === undefined
    ? {}
    : { nativeDevelopment: config.NATIVE_DEVELOPMENT };
}

function stepLimits(config: Config): {
  roomPostMaxPerTask: number;
  maxToolRounds: number;
  defaultBudget: DefaultBudget;
  nativeDevelopment?: boolean;
} {
  return {
    roomPostMaxPerTask: config.ROOM_POST_MAX_PER_TASK,
    maxToolRounds: config.AGENT_MAX_TOOL_ROUNDS,
    defaultBudget: {
      dailyUsdMicros: config.AGENT_DEFAULT_DAILY_BUDGET_USD_MICROS,
      monthlyUsdMicros: config.AGENT_DEFAULT_MONTHLY_BUDGET_USD_MICROS,
    },
    ...nativeDevelopment(config),
  };
}

function computerClient(config: Config): { computerClient?: ComputerClient } {
  const url = config.COMPUTER_URL;
  const cert = config.COMPUTER_TLS_CERT;
  const key = config.COMPUTER_TLS_KEY;
  const ca = config.COMPUTER_TLS_CA;
  if (!url || !cert || !key || !ca) return {};
  return {
    computerClient: createComputerClient({
      url,
      tls: { cert: readFileSync(cert), key: readFileSync(key), ca: readFileSync(ca) },
      ...(config.COMPUTER_ACTION_TIMEOUT_MS !== undefined && {
        actionTimeoutMs: config.COMPUTER_ACTION_TIMEOUT_MS,
      }),
    }),
  };
}

function brainClient(config: Config): { brainClient?: BrainClient } {
  const { MEMORY_ENGINE_URL: url, MEMORY_ENGINE_TLS_CERT: cert } = config;
  const { MEMORY_ENGINE_TLS_KEY: key, MEMORY_ENGINE_TLS_CA: ca } = config;
  if (!url) return {};
  if (!cert || !key || !ca) return { brainClient: createBrainClient({ url }) };
  const tls = { cert: readFileSync(cert), key: readFileSync(key), ca: readFileSync(ca) };
  return { brainClient: createBrainClient({ url, tls }) };
}

function memoryEngineClients(config: Config): {
  brainClient?: BrainClient;
  retrievalClient?: RetrievalClient;
} {
  const retrieval = createRetrievalClient(config);
  return {
    ...brainClient(config),
    ...(retrieval === undefined ? {} : { retrievalClient: retrieval }),
  };
}

function routinesClient(config: Config): { routinesClient?: RoutinesClient } {
  const { ROUTINES_API_URL: url, ROUTINES_API_TLS_CERT: cert } = config;
  const { ROUTINES_API_TLS_KEY: key, ROUTINES_API_TLS_CA: ca } = config;
  if (!url || !cert || !key || !ca) return {};
  const tls = { cert: readFileSync(cert), key: readFileSync(key), ca: readFileSync(ca) };
  return { routinesClient: createRoutinesClient({ url, tls }) };
}

export function resultStore(config: Config): { resultStore?: ResultStore } {
  const { SHARED_FILES_S3_ENDPOINT: endpoint, SHARED_FILES_S3_ACCESS_KEY: accessKey } = config;
  const { SHARED_FILES_S3_SECRET_KEY: secretKey, SHARED_FILES_S3_REGION: region } = config;
  const bucket = config.SHARED_FILES_S3_BUCKET ?? SHARED_BUCKET;
  if (endpoint === undefined || accessKey === undefined || secretKey === undefined) return {};
  const store = createS3Store({ endpoint, accessKey, secretKey, region, bucket });
  return { resultStore: sharedFilesResultStore(store) };
}

function modelGatewayTls(config: Config): GrpcTlsOptions | undefined {
  const { MODEL_GATEWAY_TLS_CERT: cert, MODEL_GATEWAY_TLS_KEY: key } = config;
  const { MODEL_GATEWAY_TLS_CA: ca } = config;
  if (cert === undefined || key === undefined || ca === undefined) return undefined;
  return { cert: readFileSync(cert), key: readFileSync(key), ca: readFileSync(ca) };
}

export function createModelClient(config: Config, baseUrl: string) {
  const tls = modelGatewayTls(config);
  return createGrpcClient(ModelGateway, { baseUrl, ...(tls === undefined ? {} : { tls }) });
}

function optionalClients(config: Config) {
  return {
    ...computerClient(config),
    ...routinesClient(config),
    ...memoryEngineClients(config),
    ...resultStore(config),
  };
}

async function createWorker(
  config: Config,
  pool: pg.Pool,
  gateway: string,
  connection: NativeConnection,
  logger: ReturnType<typeof createLogger>,
  guardClientFor: GuardResolver['resolve'],
): Promise<Worker> {
  return Worker.create({
    connection,
    namespace: config.TEMPORAL_NAMESPACE,
    taskQueue: AGENT_WORKER_QUEUE,
    activities: createActivities({
      model: createModelClient(config, gateway),
      pool,
      logger,
      guardClientFor,
      ...stepLimits(config),
      ...optionalClients(config),
    }),
    ...dataConverterOption(
      temporalWorkerDataConverter(config, { observe: { logger, service: 'agent-worker' } }),
    ),
  });
}

const WORKER_POOL_MAX = 16;

async function startWorker(
  config: Config,
  url: string,
  gateway: string,
  onFatal: FatalHandler,
): Promise<() => Promise<void>> {
  const logger = createLogger(SERVICE_NAME, config.LOG_LEVEL);
  const pool = createPool(url, { max: WORKER_POOL_MAX });
  let guard = noGuard;
  let connection: NativeConnection | undefined;
  let worker: Worker;
  try {
    guard = guardResolver(config, logger);
    connection = await NativeConnection.connect(temporalConnectOptions(config));
    worker = await createWorker(config, pool, gateway, connection, logger, guard.resolve);
  } catch (err) {
    guard.close();
    await connection?.close().catch(() => undefined);
    await pool.end().catch(() => undefined);
    throw err;
  }
  return closingGuard(runWorker(worker, pool, connection, logger, onFatal), guard);
}

function closingGuard(stop: () => Promise<void>, guard: GuardResolver): () => Promise<void> {
  return async () => {
    await stop();
    guard.close();
  };
}

function runWorker(
  worker: Worker,
  pool: pg.Pool,
  conn: NativeConnection,
  logger: ReturnType<typeof createLogger>,
  onFatal: FatalHandler,
): () => Promise<void> {
  const done = worker.run().catch((err: unknown) => {
    logger.error({ err }, 'worker run failed');
    onFatal(err);
  });
  return async () => {
    worker.shutdown();
    await done;
    await pool.end();
    await conn.close();
  };
}

export function missingWorkerKeys(config: Config): string[] {
  return (['DATABASE_URL', 'MODEL_GATEWAY_URL'] as const).filter(
    (key) => config[key] === undefined,
  );
}

export function idleReason(missing: readonly string[]): string {
  return `agent-worker is not polling the ${AGENT_WORKER_QUEUE} task queue: ${missing.join(', ')} unset`;
}

export async function start(
  config: Config,
  onFatal: FatalHandler = () => undefined,
  logger: Logger = createLogger(SERVICE_NAME, config.LOG_LEVEL),
): Promise<HealthServer> {
  const missing = missingWorkerKeys(config);
  const reason = missing.length === 0 ? undefined : idleReason(missing);
  if (missing.length === 0) checkGrpcPeers(config, logger);
  const health = await startHealthServer({
    service: SERVICE_NAME,
    port: config.PORT,
    logger,
    notReady: () => reason,
  });
  if (config.DATABASE_URL === undefined || config.MODEL_GATEWAY_URL === undefined) {
    logger.error(
      { event: 'worker.disabled', missing },
      `${String(reason)}; agent steps are never executed`,
    );
    return health;
  }
  logGateModeUnread(logger, config.GUARD_URL !== undefined);
  return withWorker(health, config, config.DATABASE_URL, config.MODEL_GATEWAY_URL, onFatal);
}

function checkGrpcPeers(config: Config, logger: Logger): void {
  checkPeerUrls(
    {
      MODEL_GATEWAY_URL: config.MODEL_GATEWAY_URL,
      GUARD_URL: config.GUARD_URL,
      COMPUTER_URL: config.COMPUTER_URL,
      MEMORY_ENGINE_URL: config.MEMORY_ENGINE_URL,
    },
    logger,
  );
}

async function withWorker(
  health: HealthServer,
  config: Config,
  url: string,
  gateway: string,
  onFatal: FatalHandler,
): Promise<HealthServer> {
  let stopWorker: () => Promise<void>;
  try {
    stopWorker = await startWorker(config, url, gateway, onFatal);
  } catch (err) {
    await health.close();
    throw err;
  }
  return {
    ...health,
    close: async () => {
      await stopWorker();
      await health.close();
    },
  };
}

await runAsMain(import.meta.url, () =>
  start(loadConfig(configSchema), () => {
    process.exit(1);
  }),
);
