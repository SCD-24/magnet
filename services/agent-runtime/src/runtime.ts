import { readFileSync } from 'node:fs';
import { createPool } from '@magnet/db';
import {
  Agents,
  ChannelLinks,
  MemoryContext,
  PolicyGuard,
  ProviderConnections,
  ToolCatalog,
} from '@magnet/guard-proto';
import { AGENT_RUNTIME_QUEUE, AGENT_WORKER_QUEUE } from '@magnet/runtime-contracts';
import type { NotifyItem, RuntimeActivities } from '@magnet/runtime-contracts';
import { createGrpcClient } from '@magnet/service-kit';
import type { Logger } from '@magnet/service-kit';
import { Client, Connection } from '@temporalio/client';
import { NativeConnection, Worker } from '@temporalio/worker';
import pg from 'pg';
import { createRuntimeActivities } from './activities.js';
import type { GuardClient } from './agent-message-guard.js';
import { agentMessageLimits, missingDeliveryKeys, wakeRetryLimits } from './config.js';
import type { Config } from './config.js';
import { logAlerts } from './guard-error.js';
import { createDeliveryActivities } from './delivery-activities.js';
import type { DeliveryDeps } from './delivery-activities.js';
import { DIGEST_SIGNAL, digestWorkflowId } from './delivery-types.js';
import type { DeliveryActivities } from './delivery-types.js';
import { createNotifyClient } from './notify-client.js';
import { createAgentDeletedSubscriber } from './agent-deleted-subscriber.js';
import { createAgentMessageSubscriber } from './agent-message-subscriber.js';
import { createControlSubscriber } from './control-subscriber.js';
import { createHeldWakeApprovalSubscriber } from './held-wake-approval-subscriber.js';
import { createPollerMonitor, TASK_QUEUE_TYPE_ACTIVITY } from './poller-monitor.js';
import type { PollerMonitor, PollerProbe } from './poller-monitor.js';
import { createRoomReplySubscriber } from './room-reply-subscriber.js';
import { createSubscriber } from './subscriber.js';
import { warnWebSearchUnreachable } from './web-search-warning.js';
import { workflowBundlerOptions, workflowsPath } from './workflow-bundle.js';

/** Handle to stop the running runtime. */
export interface RuntimeHandle {
  close(): Promise<void>;
}

/** Config narrowed to the keys the runtime needs. */
export type RuntimeConfig = Config & {
  DATABASE_URL: string;
  REGISTRY_URL: string;
  MEMORY_ENGINE_URL: string;
};

/**
 * Keys without which the runtime cannot route messages or run tasks. The tool catalog, Policy
 * Guard and channel delivery (TOOL_REGISTRY_URL, GUARD_URL, RUNTIME_TLS_*) are optional outside
 * production and each turns its own feature off when unset; config.ts requires them in production.
 */
export const CORE_RUNTIME_KEYS = ['DATABASE_URL', 'REGISTRY_URL', 'MEMORY_ENGINE_URL'] as const;

/**
 * Names (never values) of the unset core keys; empty when the runtime can start.
 * @param config - parsed configuration.
 */
export function missingRuntimeKeys(config: Config): string[] {
  return CORE_RUNTIME_KEYS.filter((key) => config[key] === undefined);
}

/**
 * Whether every core runtime dependency is configured.
 * @param config - parsed configuration.
 */
export function isRuntimeConfigured(config: Config): config is RuntimeConfig {
  return missingRuntimeKeys(config).length === 0;
}

/** The RUNTIME_TLS_* files, when all three are set (config.ts enforces all or none for tools). */
function tlsFiles(config: Config): { cert: string; key: string; ca: string } | undefined {
  const { RUNTIME_TLS_CERT: cert, RUNTIME_TLS_KEY: key, RUNTIME_TLS_CA: ca } = config;
  if (cert === undefined || key === undefined || ca === undefined) return undefined;
  return { cert, key, ca };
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
  const entry = workflowsPath();
  const worker = await Worker.create({
    connection,
    namespace: config.TEMPORAL_NAMESPACE,
    taskQueue: AGENT_RUNTIME_QUEUE,
    workflowsPath: entry,
    bundlerOptions: workflowBundlerOptions(entry),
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

function tlsMaterial(config: Config) {
  const files = tlsFiles(config);
  if (files === undefined) {
    throw new Error('RUNTIME_TLS_CERT, RUNTIME_TLS_KEY and RUNTIME_TLS_CA must be set');
  }
  return {
    cert: readFileSync(files.cert),
    key: readFileSync(files.key),
    ca: readFileSync(files.ca),
  };
}

/**
 * Tool catalog client over mTLS as the agent-runtime workload.
 * @param config - runtime configuration.
 * @param logger - service logger.
 * @returns the ToolCatalog client, or undefined (agents get no catalog tools) when not configured.
 */
function toolCatalogClient(config: RuntimeConfig, logger: Logger) {
  if (config.TOOL_REGISTRY_URL === undefined || tlsFiles(config) === undefined) {
    const missing = [
      ...(config.TOOL_REGISTRY_URL === undefined ? (['TOOL_REGISTRY_URL'] as const) : []),
      ...(tlsFiles(config) === undefined ? (['RUNTIME_TLS_*'] as const) : []),
    ];
    logger.warn(
      { event: 'tools.disabled', missing },
      'tool catalog disabled: TOOL_REGISTRY_URL or RUNTIME_TLS_* unset; agents run without catalog tools',
    );
    return undefined;
  }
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
function guardClient(config: RuntimeConfig, logger: Logger) {
  if (config.GUARD_URL === undefined) {
    logger.warn(
      { event: 'agent_messaging.disabled', reason: 'guard_unset' },
      'agent messaging disabled: GUARD_URL unset; send_agent_message is not offered and agents are not told they can message teammates',
    );
    return undefined;
  }
  return createGrpcClient(PolicyGuard, { baseUrl: config.GUARD_URL, tls: tlsMaterial(config) });
}

/**
 * Model gateway ProviderConnections client (HasCredentials for the web-search key); mTLS when the
 * URL is https:// and the RUNTIME_TLS_* trio is set. Absent when MODEL_GATEWAY_URL is unset (web_search is then not offered).
 * Exported for tests.
 */
export function providerConnectionsClient(config: RuntimeConfig) {
  if (config.MODEL_GATEWAY_URL === undefined) return undefined;
  const tls =
    config.MODEL_GATEWAY_URL.startsWith('https://') && tlsFiles(config) !== undefined
      ? tlsMaterial(config)
      : undefined;
  return createGrpcClient(ProviderConnections, {
    baseUrl: config.MODEL_GATEWAY_URL,
    ...(tls === undefined ? {} : { tls }),
  });
}

const withAt = (handle: string): string =>
  handle === '' || handle.startsWith('@') ? handle : `@${handle}`;

/**
 * Registry Agents client whose ResolveHandle accepts the bare handle that message mentions and
 * `send_agent_message` carry: the registry stores handles `@`-prefixed, so a bare one never matched.
 */
function agentsClient(config: RuntimeConfig) {
  const client = createGrpcClient(Agents, { baseUrl: config.REGISTRY_URL });
  const resolveHandle: typeof client.resolveHandle = (req, options) =>
    client.resolveHandle({ ...req, handle: withAt(req.handle ?? '') }, options);
  return { ...client, resolveHandle };
}

/** Test seam: replaces a client the runtime would otherwise build from its configuration. */
export interface RuntimeOverrides {
  /** Policy Guard stand-in; with it send_agent_message is on although GUARD_URL is unset. */
  guard?: GuardClient;
}

function grpcClients(config: RuntimeConfig, logger: Logger, overrides: RuntimeOverrides) {
  const guard = overrides.guard ?? guardClient(config, logger);
  return {
    agents: agentsClient(config),
    memory: createGrpcClient(MemoryContext, { baseUrl: config.MEMORY_ENGINE_URL }),
    tools: toolCatalogClient(config, logger),
    providerConnections: providerConnectionsClient(config),
    guard,
  };
}

/** Counts agent-worker pollers through Temporal's DescribeTaskQueue. */
function pollerProbe(temporal: Client, namespace: string): PollerProbe {
  return async (queue) => {
    const res = await temporal.workflowService.describeTaskQueue({
      namespace,
      taskQueue: { name: queue },
      taskQueueType: TASK_QUEUE_TYPE_ACTIVITY,
    });
    return res.pollers?.length ?? 0;
  };
}

/** Runtime activities; the tool catalog and guard are passed only when configured. */
function runtimeActivities(
  clients: ReturnType<typeof grpcClients>,
  pool: pg.Pool,
  logger: Logger,
  limits: ReturnType<typeof agentMessageLimits>,
  computer: { computerConfigured: boolean; filesConfigured: boolean },
  config: RuntimeConfig,
) {
  const { agents, memory, tools, guard, providerConnections } = clients;
  warnWebSearchUnreachable(config, providerConnections, logger);
  return createRuntimeActivities({
    ...{ pool, memory, agents, logger, agentMessageLimits: limits, ...computer },
    alerts: logAlerts(logger),
    ...(config.WEB_SEARCH_PROVIDER === undefined
      ? {}
      : { webSearchProvider: config.WEB_SEARCH_PROVIDER }),
    ...(providerConnections ? { providerConnections } : {}),
    ...(tools ? { tools } : {}),
    ...(guard ? { guard } : {}),
  });
}

/** Watch agent-worker's queue for pollers (logs only). */
function startPollerMonitor(temporal: Client, config: RuntimeConfig, logger: Logger) {
  const probe = pollerProbe(temporal, config.TEMPORAL_NAMESPACE);
  const monitor = createPollerMonitor({ probe, queues: [AGENT_WORKER_QUEUE], logger });
  monitor.start();
  return monitor;
}

interface Parts {
  monitor: PollerMonitor;
  subscribers: { stop(): Promise<void> }[];
  worker: Worker;
  running: Promise<void>;
  clientConn: Connection;
  connection: NativeConnection;
  pool: pg.Pool;
}

function handleOf(parts: Parts): RuntimeHandle {
  const { monitor, subscribers, worker, running, clientConn, connection, pool } = parts;
  return {
    async close() {
      monitor.stop();
      await Promise.all(subscribers.map((s) => s.stop()));
      worker.shutdown();
      await running;
      await clientConn.close();
      await connection.close();
      await pool.end();
    },
  };
}

/** Computer tools are offered only with a Computer Runtime that drives real VMs. */
function computerEnabled(config: RuntimeConfig): boolean {
  return config.COMPUTER_URL !== undefined && config.COMPUTER_VMS_AVAILABLE;
}

/** Files tools need the Computer Runtime but no VMs: they work on the agent's shared folder. */
function filesEnabled(config: RuntimeConfig): boolean {
  return config.COMPUTER_URL !== undefined;
}

/** Which runtime-executed tool families this deployment offers. */
function toolFamilies(config: RuntimeConfig): {
  computerConfigured: boolean;
  filesConfigured: boolean;
} {
  return { computerConfigured: computerEnabled(config), filesConfigured: filesEnabled(config) };
}

/** Event-log subscribers the runtime runs: task routing, agent-message delivery, room reply mentions, approved held room wakes, control lock, agent deletion. */
const SUBSCRIBERS = [
  createSubscriber,
  createAgentMessageSubscriber,
  createRoomReplySubscriber,
  createHeldWakeApprovalSubscriber,
  createControlSubscriber,
  createAgentDeletedSubscriber,
] as const;

function allActivities(p: {
  config: RuntimeConfig;
  clients: ReturnType<typeof grpcClients>;
  pool: pg.Pool;
  logger: Logger;
  limits: ReturnType<typeof agentMessageLimits>;
  temporal: Client;
}) {
  const { config, clients, pool, logger, limits, temporal } = p;
  return {
    ...runtimeActivities(clients, pool, logger, limits, toolFamilies(config), config),
    ...createDeliveryActivities(deliveryDeps(config, pool, temporal, logger)),
  };
}

/** The room fan-out cap, retry cap and alert recorder the wake subscribers share. */
function wakeSettings(config: RuntimeConfig, logger: Logger) {
  return {
    roomMaxWakes: config.ROOM_MAX_WAKES_PER_MESSAGE,
    alerts: logAlerts(logger),
    wakeRetry: wakeRetryLimits(config),
  };
}

/**
 * Start the Temporal worker and the message.received and agent.message subscribers.
 * @param config - configuration with all runtime keys set.
 * @param logger - service logger.
 * @param overrides - test seam: clients to use instead of the configured ones.
 * @returns a handle that stops subscriber, worker, and pool.
 */
export async function startRuntime(
  config: RuntimeConfig,
  logger: Logger,
  overrides: RuntimeOverrides = {},
): Promise<RuntimeHandle> {
  const pool = createPool(config.DATABASE_URL);
  const clients = grpcClients(config, logger, overrides);
  const { clientConn, temporal } = await connectClient(config);
  const limits = agentMessageLimits(config);
  const parts = { config, clients, pool, logger, limits, temporal };
  const { connection, worker } = await startWorker(config, allActivities(parts));
  const listenClientFactory = (): Promise<pg.Client> => listenClient(config.DATABASE_URL);
  const deps = {
    ...{ pool, listenClientFactory, temporal, logger, agentMessageLimits: limits },
    agents: clients.agents,
    ...wakeSettings(config, logger),
    ...(clients.guard ? { guard: clients.guard } : {}),
  };
  const subscribers = SUBSCRIBERS.map((create) => create(deps));
  const running = worker.run();
  await Promise.all(subscribers.map((s) => s.start()));
  const monitor = startPollerMonitor(temporal, config, logger);
  logger.info({ event: 'runtime.started' }, 'routing messages and running tasks');
  return handleOf({ monitor, subscribers, worker, running, clientConn, connection, pool });
}
