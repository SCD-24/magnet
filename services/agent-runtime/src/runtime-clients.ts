import { readFileSync } from 'node:fs';
import type { Client } from '@connectrpc/connect';
import {
  Agents,
  Computer,
  MemoryContext,
  ModelGateway,
  PolicyGuard,
  ProviderConnections,
  Retrieval,
  ToolCatalog,
} from '@magnet/guard-proto';
import { createGrpcClient } from '@magnet/service-kit';
import type { Logger } from '@magnet/service-kit';
import type { GuardClient } from './agent-message-guard.js';
import type { Config } from './config.js';
import { spireEntriesFromConfig } from './spire-entries.js';
import type { SpireEntries } from './spire-entries.js';

/** Config narrowed to the keys the runtime needs. */
export type RuntimeConfig = Config & {
  DATABASE_URL: string;
  REGISTRY_URL: string;
  MEMORY_ENGINE_URL: string;
};

/** Test seam: replaces a client the runtime would otherwise build from its configuration. */
export interface RuntimeOverrides {
  /** Policy Guard stand-in; with it send_agent_message is on although GUARD_URL is unset. */
  guard?: GuardClient;
}

/** The RUNTIME_TLS_* files, when all three are set (config.ts enforces all or none for tools). */
function tlsFiles(config: Config): { cert: string; key: string; ca: string } | undefined {
  const { RUNTIME_TLS_CERT: cert, RUNTIME_TLS_KEY: key, RUNTIME_TLS_CA: ca } = config;
  if (cert === undefined || key === undefined || ca === undefined) return undefined;
  return { cert, key, ca };
}

/**
 * Read the RUNTIME_TLS_* files.
 * @param config - runtime configuration.
 * @throws when the RUNTIME_TLS_* trio is not set.
 */
export function tlsMaterial(config: Config) {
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
 * mTLS material when the URL is https:// (plaintext for http://, as Compose uses); throws if the trio is unset.
 * @param config - runtime configuration.
 * @param url - the peer's base URL.
 */
export function peerTls(
  config: Config,
  url: string,
): { tls: ReturnType<typeof tlsMaterial> } | object {
  return url.startsWith('https://') ? { tls: tlsMaterial(config) } : {};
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

/**
 * Model gateway ModelGateway client (RouteModel for a spawned sub-agent's model); mTLS when the
 * URL is https:// and the RUNTIME_TLS_* trio is set. Absent when MODEL_GATEWAY_URL is unset
 * (every sub-agent then runs on its parent's model). Exported for tests.
 * @param config - runtime configuration.
 */
export function modelGatewayClient(config: RuntimeConfig) {
  if (config.MODEL_GATEWAY_URL === undefined) return undefined;
  const tls =
    config.MODEL_GATEWAY_URL.startsWith('https://') && tlsFiles(config) !== undefined
      ? tlsMaterial(config)
      : undefined;
  return createGrpcClient(ModelGateway, {
    baseUrl: config.MODEL_GATEWAY_URL,
    ...(tls === undefined ? {} : { tls }),
  });
}

/**
 * computer-runtime client (GetComputerSettings for the agent's placement, ClearTaskScratch for an
 * ended task); mTLS when the URL is https:// and the RUNTIME_TLS_* trio is set. Absent when
 * COMPUTER_URL is unset or the trio is missing for an https URL (the placement is then reported as
 * unknown and no scratch folder is cleared).
 * Exported for tests.
 */
export function computerClient(config: RuntimeConfig) {
  const url = config.COMPUTER_URL;
  if (url === undefined) return undefined;
  const tls = tlsFiles(config) === undefined ? undefined : tlsMaterial(config);
  if (url.startsWith('https://') && tls === undefined) return undefined;
  return createGrpcClient(Computer, { baseUrl: url, ...(tls === undefined ? {} : { tls }) });
}

const withAt = (handle: string): string =>
  handle === '' || handle.startsWith('@') ? handle : `@${handle}`;

/**
 * Registry Agents client whose ResolveHandle accepts the bare handle that message mentions and
 * `send_agent_message` carry: the registry stores handles `@`-prefixed, so a bare one never matched.
 */
function agentsClient(config: RuntimeConfig): Client<typeof Agents> {
  const client = createGrpcClient(Agents, {
    baseUrl: config.REGISTRY_URL,
    ...peerTls(config, config.REGISTRY_URL),
  });
  const resolveHandle: typeof client.resolveHandle = (req, options) =>
    client.resolveHandle({ ...req, handle: withAt(req.handle ?? '') }, options);
  return { ...client, resolveHandle };
}

/** The clients grpcClients builds. */
export interface GrpcClients {
  agents: ReturnType<typeof agentsClient>;
  memory: ReturnType<typeof createGrpcClient<typeof MemoryContext>>;
  retrieval: ReturnType<typeof createGrpcClient<typeof Retrieval>>;
  tools: ReturnType<typeof toolCatalogClient>;
  providerConnections: ReturnType<typeof providerConnectionsClient>;
  modelGateway: ReturnType<typeof modelGatewayClient>;
  computer: ReturnType<typeof computerClient>;
  guard: GuardClient | ReturnType<typeof guardClient>;
  spire: SpireEntries;
}

/**
 * Every gRPC client the runtime activities and subscribers use.
 * @param config - runtime configuration.
 * @param logger - service logger.
 * @param overrides - test seam: clients to use instead of the configured ones.
 */
export function grpcClients(
  config: RuntimeConfig,
  logger: Logger,
  overrides: RuntimeOverrides,
): GrpcClients {
  const guard = overrides.guard ?? guardClient(config, logger);
  return {
    agents: agentsClient(config),
    memory: createGrpcClient(MemoryContext, {
      baseUrl: config.MEMORY_ENGINE_URL,
      ...peerTls(config, config.MEMORY_ENGINE_URL),
    }),
    retrieval: createGrpcClient(Retrieval, {
      baseUrl: config.MEMORY_ENGINE_URL,
      ...peerTls(config, config.MEMORY_ENGINE_URL),
    }),
    tools: toolCatalogClient(config, logger),
    providerConnections: providerConnectionsClient(config),
    modelGateway: modelGatewayClient(config),
    computer: computerClient(config),
    guard,
    spire: spireEntriesFromConfig(config, logger),
  };
}
