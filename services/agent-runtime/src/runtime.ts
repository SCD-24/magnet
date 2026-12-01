import { createPool } from '@magnet/db';
import { ChannelLinks } from '@magnet/guard-proto';
import { AGENT_RUNTIME_QUEUE, AGENT_WORKER_QUEUE } from '@magnet/runtime-contracts';
import type { RuntimeActivities } from '@magnet/runtime-contracts';
import { checkPeerUrls, createGrpcClient, temporalConnectOptions } from '@magnet/service-kit';
import {
  dataConverterOption,
  temporalClientDataConverter,
  temporalWorkerDataConverter,
} from '@magnet/service-kit/temporal';
import type { Logger } from '@magnet/service-kit';
import { Context } from '@temporalio/activity';
import { Client, Connection } from '@temporalio/client';
import { NativeConnection, Worker } from '@temporalio/worker';
import pg from 'pg';
import { createRuntimeActivities } from './activities.js';
import {
  agentMessageLimits,
  missingDeliveryKeys,
  nativeDevelopment,
  subAgentLimits,
  wakeRetryLimits,
  workItemWakeLimits,
  workItemWakesEnabled,
  workItemWakesWarning,
} from './config.js';
import type { Config } from './config.js';
import { eventLogAlerts } from './event-log-alerts.js';
import { workItemPurgeSettings, workItemPurgeWarning } from './work-item-purge-config.js';
import { startWorkItemPurge } from './work-item-purge.js';
import { logAlerts } from './guard-error.js';
import { createDeliveryActivities } from './delivery-activities.js';
import type { DeliveryDeps } from './delivery-activities.js';
import { DIGEST_SIGNAL, digestWorkflowId } from './delivery-types.js';
import type { DeliveryActivities, DigestRef } from './delivery-types.js';
import { createNotifyClient } from './notify-client.js';
import { createAgentDeletedSubscriber } from './agent-deleted-subscriber.js';
import { createAgentMessageSubscriber } from './agent-message-subscriber.js';
import {
  createAgentReplyReturnSubscriber,
  createTaskFailedReturnSubscriber,
} from './agent-reply-return.js';
import { createControlSubscriber } from './control-subscriber.js';
import { createHeldWakeApprovalSubscriber } from './held-wake-approval-subscriber.js';
import { createKeepAwakeCheckSubscriber } from './keep-awake-check-subscriber.js';
import { grpcClients, peerTls, providerConnectionsClient, tlsMaterial } from './runtime-clients.js';
import type { RuntimeConfig, RuntimeOverrides } from './runtime-clients.js';
import { createPollerMonitor, TASK_QUEUE_TYPE_ACTIVITY } from './poller-monitor.js';
import type { PollerProbe } from './poller-monitor.js';
import { createProgramsRestoredSubscriber } from './programs-restored-subscriber.js';
import { createRoomReplySubscriber } from './room-reply-subscriber.js';
import { createSubscriber } from './subscriber.js';
import { createQuestionAnsweredSubscriber } from './question-answered-subscriber.js';
import { createTaskCancelSubscriber } from './task-cancel-subscriber.js';
import { createThreadCompactSubscriber } from './thread-compact-subscriber.js';
import { warnWebSearchUnreachable } from './web-search-warning.js';
import { createWakeFiredSubscriber } from './wake-fired-subscriber.js';
import { createWorkItemWakeSubscriber } from './work-item-wake-budget.js';
import { workflowBundlerOptions, workflowsPath } from './workflow-bundle.js';
import { createPlanRunClient } from './plan-run-client.js';
import { computerWorkspaces } from './workspace-client.js';

export { providerConnectionsClient };
export type { RuntimeConfig, RuntimeOverrides };

/** Handle to stop the running runtime. */
export interface RuntimeHandle {
  close(): Promise<void>;
}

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

async function listenClient(url: string): Promise<pg.Client> {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  return client;
}

/** The converter hook that counts plaintext payloads (#946 step 2). */
const observe = (logger: Logger) => ({ observe: { logger, service: 'agent-runtime' } });

async function startWorker(
  config: RuntimeConfig,
  activities: RuntimeActivities & DeliveryActivities,
  logger: Logger,
): Promise<{ connection: NativeConnection; worker: Worker }> {
  const connection = await NativeConnection.connect(temporalConnectOptions(config));
  const entry = workflowsPath();
  const worker = await Worker.create({
    connection,
    namespace: config.TEMPORAL_NAMESPACE,
    taskQueue: AGENT_RUNTIME_QUEUE,
    workflowsPath: entry,
    bundlerOptions: workflowBundlerOptions(entry),
    activities,
    ...dataConverterOption(temporalWorkerDataConverter(config, observe(logger))),
  });
  return { connection, worker };
}

async function connectClient(
  config: RuntimeConfig,
  logger: Logger,
): Promise<{ clientConn: Connection; temporal: Client }> {
  const clientConn = await Connection.connect(temporalConnectOptions(config));
  const temporal = new Client({
    connection: clientConn,
    namespace: config.TEMPORAL_NAMESPACE,
    ...dataConverterOption(temporalClientDataConverter(config, observe(logger))),
  });
  return { clientConn, temporal };
}

function digestSignaler(temporal: Client): NonNullable<DeliveryDeps['signalDigest']> {
  return async ({
    userId,
    agentId,
    items,
  }: {
    userId: string;
    agentId: string;
    items: DigestRef[];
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
    notify: createNotifyClient({ url, tls }),
    signalDigest: digestSignaler(temporal),
    channelLinks: createGrpcClient(ChannelLinks, {
      baseUrl: registry,
      ...peerTls(config, registry),
    }),
  } satisfies DeliveryDeps;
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

/** Sub-agent working folders: only with a Computer Runtime client and NATIVE_DEVELOPMENT on. */
function workspaceDeps(clients: ReturnType<typeof grpcClients>, config: RuntimeConfig) {
  const { computer } = clients;
  if (computer === undefined || !nativeDevelopment(config)) return {};
  return { workspaces: computerWorkspaces(computer) };
}

/**
 * The plan-run client, its budget and the running activity's context (heartbeats and
 * cancellation; read only inside the activity): only with a Computer Runtime client and
 * NATIVE_DEVELOPMENT on.
 */
function planRunDeps(clients: ReturnType<typeof grpcClients>, config: RuntimeConfig) {
  const { computer } = clients;
  if (computer === undefined || !nativeDevelopment(config)) return {};
  return {
    planRuns: createPlanRunClient(computer),
    planRunMaxMinutes: config.PLAN_RUN_MAX_MINUTES,
    activityContext: () => Context.current(),
  };
}

/** The dependencies that exist only while NATIVE_DEVELOPMENT is on. */
function nativeDevelopmentDeps(clients: ReturnType<typeof grpcClients>, config: RuntimeConfig) {
  return { ...workspaceDeps(clients, config), ...planRunDeps(clients, config) };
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
  const { agents, memory, tools, guard, providerConnections, spire } = clients;
  warnWebSearchUnreachable(config, providerConnections, logger);
  return createRuntimeActivities({
    ...{ pool, memory, agents, logger, agentMessageLimits: limits, spire, ...computer },
    alerts: logAlerts(logger),
    subAgentLimits: subAgentLimits(config),
    ...(config.WEB_SEARCH_PROVIDER === undefined
      ? {}
      : { webSearchProvider: config.WEB_SEARCH_PROVIDER }),
    ...(providerConnections ? { providerConnections } : {}),
    ...(clients.modelGateway ? { modelGateway: clients.modelGateway } : {}),
    ...(tools ? { tools } : {}),
    ...(guard ? { guard } : {}),
    ...(clients.computer ? { computerRuntime: clients.computer } : {}),
    ...{ retrieval: clients.retrieval, ...nativeDevelopmentDeps(clients, config) },
  });
}

/**
 * The runtime's gRPC clients, built after its gRPC peer URL settings pass `checkPeerUrls`
 * (http:// warns, and is refused when NODE_ENV is production).
 * @param config - runtime configuration.
 * @param logger - service logger.
 * @param overrides - test seam: clients to use instead of the configured ones.
 */
function checkedClients(config: RuntimeConfig, logger: Logger, overrides: RuntimeOverrides) {
  checkPeerUrls(
    {
      REGISTRY_URL: config.REGISTRY_URL,
      MEMORY_ENGINE_URL: config.MEMORY_ENGINE_URL,
      TOOL_REGISTRY_URL: config.TOOL_REGISTRY_URL,
      GUARD_URL: config.GUARD_URL,
      MODEL_GATEWAY_URL: config.MODEL_GATEWAY_URL,
      COMPUTER_URL: config.COMPUTER_URL,
      REGISTRY_MTLS_URL: config.REGISTRY_MTLS_URL,
      SPIRE_SERVER_ADDRESS: config.SPIRE_SERVER_ADDRESS,
    },
    logger,
  );
  return grpcClients(config, logger, overrides);
}

/** Start the timers: the poller watch on agent-worker's queue (logs only) and the done-item purge. */
function startTimers(p: {
  temporal: Client;
  config: RuntimeConfig;
  logger: Logger;
  pool: pg.Pool;
}) {
  const { temporal, config, logger, pool } = p;
  const probe = pollerProbe(temporal, config.TEMPORAL_NAMESPACE);
  const monitor = createPollerMonitor({ probe, queues: [AGENT_WORKER_QUEUE], logger });
  monitor.start();
  const purgeWarning = workItemPurgeWarning(config);
  if (purgeWarning !== undefined)
    logger.warn({ event: 'config.work_item_purge_invalid' }, purgeWarning);
  return [monitor, startWorkItemPurge(pool, logger, workItemPurgeSettings(config))];
}

interface Parts {
  timers: { stop(): void }[];
  subscribers: { stop(): Promise<void> }[];
  worker: Worker;
  running: Promise<void>;
  clientConn: Connection;
  connection: NativeConnection;
  pool: pg.Pool;
}

function handleOf(parts: Parts): RuntimeHandle {
  const { timers, subscribers, worker, running, clientConn, connection, pool } = parts;
  return {
    async close() {
      for (const timer of timers) timer.stop();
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

/** Event-log subscribers the runtime runs: task routing, agent-message delivery, direct-message answer return (replies and failures), room reply mentions, approved held room wakes, control lock, agent deletion, keep-awake check-ins, wake_when wakes, restart continuations, user task cancels, answers to option questions, work-item wakes, thread compaction requests. */
export const SUBSCRIBERS = [
  createSubscriber,
  createAgentMessageSubscriber,
  createAgentReplyReturnSubscriber,
  createTaskFailedReturnSubscriber,
  createRoomReplySubscriber,
  createHeldWakeApprovalSubscriber,
  createControlSubscriber,
  createAgentDeletedSubscriber,
  createKeepAwakeCheckSubscriber,
  createWakeFiredSubscriber,
  createProgramsRestoredSubscriber,
  createTaskCancelSubscriber,
  createQuestionAnsweredSubscriber,
  createWorkItemWakeSubscriber,
  createThreadCompactSubscriber,
] as const;

/**
 * The subscribers to run: all of SUBSCRIBERS, except the work-item wake subscriber while
 * WORK_ITEM_WAKES_ENABLED is off ('false', '0' or an unrecognised value; unset is on), so an
 * operator can stop agents being woken on work-item transitions.
 * @param config - configuration.
 */
export function runtimeSubscribers(config: RuntimeConfig) {
  return SUBSCRIBERS.filter(
    (create) => create !== createWorkItemWakeSubscriber || workItemWakesEnabled(config),
  );
}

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

/** The room fan-out cap, retry cap, work-item wake caps and alert recorder the wake subscribers share. */
function wakeSettings(config: RuntimeConfig, logger: Logger, pool: pg.Pool) {
  return {
    roomMaxWakes: config.ROOM_MAX_WAKES_PER_MESSAGE,
    alerts: eventLogAlerts(pool, logger),
    wakeRetry: wakeRetryLimits(config),
    workItemWakeLimits: workItemWakeLimits(config),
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
  const clients = checkedClients(config, logger, overrides);
  const wakesWarning = workItemWakesWarning(config);
  if (wakesWarning !== undefined)
    logger.warn({ event: 'config.work_item_wakes_invalid' }, wakesWarning);
  const pool = createPool(config.DATABASE_URL);
  const { clientConn, temporal } = await connectClient(config, logger);
  const limits = agentMessageLimits(config);
  const parts = { config, clients, pool, logger, limits, temporal };
  const { connection, worker } = await startWorker(config, allActivities(parts), logger);
  const listenClientFactory = (): Promise<pg.Client> => listenClient(config.DATABASE_URL);
  const deps = {
    ...{ pool, listenClientFactory, temporal, logger, agentMessageLimits: limits },
    ...{ agents: clients.agents, spire: clients.spire },
    ...wakeSettings(config, logger, pool),
    ...(clients.guard ? { guard: clients.guard } : {}),
  };
  const subscribers = runtimeSubscribers(config).map((create) => create(deps));
  const running = worker.run();
  await Promise.all(subscribers.map((s) => s.start()));
  const timers = startTimers(parts);
  logger.info({ event: 'runtime.started' }, 'routing messages and running tasks');
  return handleOf({ timers, subscribers, worker, running, clientConn, connection, pool });
}
