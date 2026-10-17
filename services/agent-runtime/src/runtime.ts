import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createPool } from '@magnet/db';
import { Agents, ChannelLinks, MemoryContext, PolicyGuard, ToolCatalog } from '@magnet/guard-proto';
import { AGENT_RUNTIME_QUEUE } from '@magnet/runtime-contracts';
import type { NotifyItem, RuntimeActivities } from '@magnet/runtime-contracts';
import { createGrpcClient } from '@magnet/service-kit';
import type { Logger } from '@magnet/service-kit';
import { Client, Connection } from '@temporalio/client';
import { NativeConnection, Worker } from '@temporalio/worker';
import pg from 'pg';
import { createRuntimeActivities } from './activities.js';
import { agentMessageLimits, missingDeliveryKeys } from './config.js';
import type { Config } from './config.js';
import { createDeliveryActivities } from './delivery-activities.js';
import type { DeliveryDeps } from './delivery-activities.js';
import { DIGEST_SIGNAL, digestWorkflowId } from './delivery-types.js';
import type { DeliveryActivities } from './delivery-types.js';
import { createNotifyClient } from './notify-client.js';
import { createAgentMessageSubscriber } from './agent-message-subscriber.js';
import { createControlSubscriber } from './control-subscriber.js';
import { createSubscriber } from './subscriber.js';

/** Handle to stop the running runtime. */
export interface RuntimeHandle {
  close(): Promise<void>;
}

/** Config narrowed to the keys the runtime needs. */
export type RuntimeConfig = Config & {
  DATABASE_URL: string;
  REGISTRY_URL: string;
  MEMORY_ENGINE_URL: string;
  TOOL_REGISTRY_URL: string;
  RUNTIME_TLS_CERT: string;
  RUNTIME_TLS_KEY: string;
  RUNTIME_TLS_CA: string;
};

/**
 * Whether every runtime dependency is configured.
 * @param config - parsed configuration.
 */
export function isRuntimeConfigured(config: Config): config is RuntimeConfig {
  return (
    config.DATABASE_URL !== undefined &&
    config.REGISTRY_URL !== undefined &&
    config.MEMORY_ENGINE_URL !== undefined &&
    config.TOOL_REGISTRY_URL !== undefined &&
    config.RUNTIME_TLS_CERT !== undefined &&
    config.RUNTIME_TLS_KEY !== undefined &&
    config.RUNTIME_TLS_CA !== undefined
  );
}

/** Resolve the workflow bundle entry: compiled .js, or the .ts source under tsx. */
export function workflowsPath(): string {
  const js = fileURLToPath(new URL('./workflows/task-workflow.js', import.meta.url));
  return existsSync(js)
    ? js
    : fileURLToPath(new URL('./workflows/task-workflow.ts', import.meta.url));
}

async function listenClient(url: string): Promise<pg.Client> {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  return client;
}

async function startWorker(
  config: RuntimeConfig,
  activities: RuntimeActivities & DeliveryActivities,
): Promise<{ connection: NativeConnection; worker: Worker }> {
  const connection = await NativeConnection.connect({ address: config.TEMPORAL_ADDRESS });
  const worker = await Worker.create({
    connection,
    namespace: config.TEMPORAL_NAMESPACE,
    taskQueue: AGENT_RUNTIME_QUEUE,
    workflowsPath: workflowsPath(),
    activities,
  });
  return { connection, worker };
}

async function connectClient(
  config: RuntimeConfig,
): Promise<{ clientConn: Connection; temporal: Client }> {
  const clientConn = await Connection.connect({ address: config.TEMPORAL_ADDRESS });
  const temporal = new Client({ connection: clientConn, namespace: config.TEMPORAL_NAMESPACE });
  return { clientConn, temporal };
}

function tlsMaterial(config: RuntimeConfig) {
  return {
    cert: readFileSync(config.RUNTIME_TLS_CERT),
    key: readFileSync(config.RUNTIME_TLS_KEY),
    ca: readFileSync(config.RUNTIME_TLS_CA),
  };
}

/**
 * Tool catalog client over mTLS as the agent-runtime workload.
 * @param config - configuration with the tool registry URL and TLS files set.
 * @returns the ToolCatalog client.
 */
function toolCatalogClient(config: RuntimeConfig) {
  return createGrpcClient(ToolCatalog, {
    baseUrl: config.TOOL_REGISTRY_URL,
    tls: tlsMaterial(config),
  });
}

function digestSignaler(temporal: Client): NonNullable<DeliveryDeps['signalDigest']> {
  return async ({
    userId,
    agentId,
    items,
  }: {
    userId: string;
    agentId: string;
    items: NotifyItem[];
  }) => {
    await temporal.workflow.signalWithStart('notificationDigestWorkflow', {
      taskQueue: AGENT_RUNTIME_QUEUE,
      workflowId: digestWorkflowId(userId, agentId),
      args: [{ userId, agentId }],
      signal: DIGEST_SIGNAL,
      signalArgs: [items],
    });
  };
}

/** Delivery dependencies; the channel gateway/registry clients exist only when configured. */
function deliveryDeps(config: RuntimeConfig, pool: pg.Pool, temporal: Client, logger: Logger) {
  const { CHANNEL_GATEWAY_NOTIFY_URL: url, REGISTRY_MTLS_URL: registry, WEB_APP_URL: web } = config;
  const missing = missingDeliveryKeys(config);
  if (url === undefined || registry === undefined || web === undefined || missing.length > 0) {
    logger.warn(
      { event: 'delivery.disabled', missing },
      'delivery disabled: required config unset',
    );
    return { pool };
  }
  const tls = tlsMaterial(config);
  return {
    pool,
    webAppUrl: web,
    notify: createNotifyClient({ url, tls }),
    signalDigest: digestSignaler(temporal),
    channelLinks: createGrpcClient(ChannelLinks, { baseUrl: registry, tls }),
  } satisfies DeliveryDeps;
}

/** Guard client over mTLS as the agent-runtime workload; absent when GUARD_URL is unset. */
function guardClient(config: RuntimeConfig) {
  if (config.GUARD_URL === undefined) return undefined;
  return createGrpcClient(PolicyGuard, { baseUrl: config.GUARD_URL, tls: tlsMaterial(config) });
}

function grpcClients(config: RuntimeConfig) {
  return {
    agents: createGrpcClient(Agents, { baseUrl: config.REGISTRY_URL }),
    memory: createGrpcClient(MemoryContext, { baseUrl: config.MEMORY_ENGINE_URL }),
    tools: toolCatalogClient(config),
    guard: guardClient(config),
  };
}

interface Parts {
  subscribers: { stop(): Promise<void> }[];
  worker: Worker;
  running: Promise<void>;
  clientConn: Connection;
  connection: NativeConnection;
  pool: pg.Pool;
}

function handleOf(parts: Parts): RuntimeHandle {
  const { subscribers, worker, running, clientConn, connection, pool } = parts;
  return {
    async close() {
      await Promise.all(subscribers.map((s) => s.stop()));
      worker.shutdown();
      await running;
      await clientConn.close();
      await connection.close();
      await pool.end();
    },
  };
}

/** Event-log subscribers the runtime runs: task routing, agent-message delivery, control lock. */
const SUBSCRIBERS = [
  createSubscriber,
  createAgentMessageSubscriber,
  createControlSubscriber,
] as const;

/**
 * Start the Temporal worker and the message.received and agent.message subscribers.
 * @param config - configuration with all runtime keys set.
 * @param logger - service logger.
 * @returns a handle that stops subscriber, worker, and pool.
 */
export async function startRuntime(config: RuntimeConfig, logger: Logger): Promise<RuntimeHandle> {
  const pool = createPool(config.DATABASE_URL);
  const { agents, memory, tools, guard } = grpcClients(config);
  const { clientConn, temporal } = await connectClient(config);
  const limits = agentMessageLimits(config);
  const activities = {
    ...createRuntimeActivities({
      ...{ pool, memory, agents, tools, logger, agentMessageLimits: limits },
      ...(guard ? { guard } : {}),
    }),
    ...createDeliveryActivities(deliveryDeps(config, pool, temporal, logger)),
  };
  const { connection, worker } = await startWorker(config, activities);
  const listenClientFactory = (): Promise<pg.Client> => listenClient(config.DATABASE_URL);
  const deps = {
    ...{ pool, listenClientFactory, agents, temporal, logger, agentMessageLimits: limits },
    roomMaxWakes: config.ROOM_MAX_WAKES_PER_MESSAGE,
  };
  const subscribers = SUBSCRIBERS.map((create) => create(deps));
  const running = worker.run();
  await Promise.all(subscribers.map((s) => s.start()));
  return handleOf({ subscribers, worker, running, clientConn, connection, pool });
}
