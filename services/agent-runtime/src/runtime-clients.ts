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

export type RuntimeConfig = Config & {
  DATABASE_URL: string;
  REGISTRY_URL: string;
  MEMORY_ENGINE_URL: string;
};

export interface RuntimeOverrides {
  guard?: GuardClient;
}

function tlsFiles(config: Config): { cert: string; key: string; ca: string } | undefined {
  const { RUNTIME_TLS_CERT: cert, RUNTIME_TLS_KEY: key, RUNTIME_TLS_CA: ca } = config;
  if (cert === undefined || key === undefined || ca === undefined) return undefined;
  return { cert, key, ca };
}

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

export function peerTls(
  config: Config,
  url: string,
): { tls: ReturnType<typeof tlsMaterial> } | object {
  return url.startsWith('https://') ? { tls: tlsMaterial(config) } : {};
}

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

export function computerClient(config: RuntimeConfig) {
  const url = config.COMPUTER_URL;
  if (url === undefined) return undefined;
  const tls = tlsFiles(config) === undefined ? undefined : tlsMaterial(config);
  if (url.startsWith('https://') && tls === undefined) return undefined;
  return createGrpcClient(Computer, { baseUrl: url, ...(tls === undefined ? {} : { tls }) });
}

const withAt = (handle: string): string =>
  handle === '' || handle.startsWith('@') ? handle : `@${handle}`;

function agentsClient(config: RuntimeConfig): Client<typeof Agents> {
  const client = createGrpcClient(Agents, {
    baseUrl: config.REGISTRY_URL,
    ...peerTls(config, config.REGISTRY_URL),
  });
  const resolveHandle: typeof client.resolveHandle = (req, options) =>
    client.resolveHandle({ ...req, handle: withAt(req.handle ?? '') }, options);
  return { ...client, resolveHandle };
}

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
