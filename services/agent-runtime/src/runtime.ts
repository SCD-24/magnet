import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createPool } from '@magnet/db';
import { Agents, MemoryContext, ToolCatalog } from '@magnet/guard-proto';
import { AGENT_RUNTIME_QUEUE } from '@magnet/runtime-contracts';
import type { RuntimeActivities } from '@magnet/runtime-contracts';
import { createGrpcClient } from '@magnet/service-kit';
import type { Logger } from '@magnet/service-kit';
import { Client, Connection } from '@temporalio/client';
import { NativeConnection, Worker } from '@temporalio/worker';
import pg from 'pg';
import { createRuntimeActivities } from './activities.js';
import type { Config } from './config.js';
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
  activities: RuntimeActivities,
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

/**
 * Tool catalog client over mTLS as the agent-runtime workload.
 * @param config - configuration with the tool registry URL and TLS files set.
 * @returns the ToolCatalog client.
 */
function toolCatalogClient(config: RuntimeConfig) {
  return createGrpcClient(ToolCatalog, {
    baseUrl: config.TOOL_REGISTRY_URL,
    tls: {
      cert: readFileSync(config.RUNTIME_TLS_CERT),
      key: readFileSync(config.RUNTIME_TLS_KEY),
      ca: readFileSync(config.RUNTIME_TLS_CA),
    },
  });
}

/**
 * Start the Temporal worker and the message subscriber.
 * @param config - configuration with all runtime keys set.
 * @param logger - service logger.
 * @returns a handle that stops subscriber, worker, and pool.
 */
export async function startRuntime(config: RuntimeConfig, logger: Logger): Promise<RuntimeHandle> {
  const pool = createPool(config.DATABASE_URL);
  const agents = createGrpcClient(Agents, { baseUrl: config.REGISTRY_URL });
  const memory = createGrpcClient(MemoryContext, { baseUrl: config.MEMORY_ENGINE_URL });
  const tools = toolCatalogClient(config);
  const { connection, worker } = await startWorker(
    config,
    createRuntimeActivities({ pool, memory, agents, tools }),
  );
  const { clientConn, temporal } = await connectClient(config);
  const listenClientFactory = (): Promise<pg.Client> => listenClient(config.DATABASE_URL);
  const subscriber = createSubscriber({ pool, listenClientFactory, agents, temporal, logger });
  const running = worker.run();
  await subscriber.start();
  return {
    async close() {
      await subscriber.stop();
      worker.shutdown();
      await running;
      await clientConn.close();
      await connection.close();
      await pool.end();
    },
  };
}
