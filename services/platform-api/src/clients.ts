import { readFileSync } from 'node:fs';
import type { Client } from '@connectrpc/connect';
import {
  AgentAdmin,
  Agents,
  BrainAdmin,
  ChannelLinks,
  Computer,
  ConnectionCredentials,
  KnowledgeAdmin,
  MemoryAdmin,
  ModelGateway,
  OAuthFlow,
  PolicyGuard,
  ProviderConnections,
  ToolAdmin,
  UserDirectory,
  UserSecrets,
} from '@magnet/guard-proto';
import { createGrpcClient } from '@magnet/service-kit';

export type TlsFiles = { cert: string; key: string; ca: string };

export type ClientDeps = {
  registry: string;
  guardUrl?: string;
  tls?: TlsFiles;
  registryMtls?: string;
  modelGatewayUrl?: string;
  computerUrl?: string;
  memoryEngineUrl?: string;
  toolRegistryUrl?: string;
  oauthBrokerUrl?: string;
  devPlaintextRegistryAdmin?: boolean;
  devPlaintextComputer?: boolean;
};

type Service = Parameters<typeof createGrpcClient>[0];

export type Clients = {
  userDirectory: Client<typeof UserDirectory>;
  agents: Client<typeof Agents>;
  guard: Client<typeof PolicyGuard> | undefined;
  channels: Client<typeof ChannelLinks> | undefined;
  agentAdmin: Client<typeof AgentAdmin> | undefined;
  models: Client<typeof ModelGateway> | undefined;
  providerConnections: Client<typeof ProviderConnections> | undefined;
  userSecrets: Client<typeof UserSecrets> | undefined;
  computer: Client<typeof Computer> | undefined;
  memoryAdmin: Client<typeof MemoryAdmin> | undefined;
  brainAdmin: Client<typeof BrainAdmin> | undefined;
  knowledgeAdmin: Client<typeof KnowledgeAdmin> | undefined;
  toolAdmin: Client<typeof ToolAdmin> | undefined;
  connectionCredentials: Client<typeof ConnectionCredentials> | undefined;
  oauthFlow: Client<typeof OAuthFlow> | undefined;
};

function readTls(files: TlsFiles): { cert: Buffer; key: Buffer; ca: Buffer } {
  return {
    cert: readFileSync(files.cert),
    key: readFileSync(files.key),
    ca: readFileSync(files.ca),
  };
}

function registryClients(deps: ClientDeps) {
  const url = deps.registryMtls ?? deps.registry;
  const secure = url.startsWith('https://') && deps.tls !== undefined;
  if (!secure && process.env.NODE_ENV === 'production') {
    throw new Error(
      'REGISTRY_URL (or REGISTRY_MTLS_URL) must be https:// with GUARD_TLS_CERT/KEY/CA (mTLS) when NODE_ENV is production',
    );
  }
  const opts = { baseUrl: url, ...(secure && deps.tls ? { tls: readTls(deps.tls) } : {}) };
  return {
    userDirectory: createGrpcClient(UserDirectory, opts),
    agents: createGrpcClient(Agents, opts),
  };
}

function mtlsClient<S extends Service>(service: S, url?: string, tls?: TlsFiles) {
  return url && tls ? createGrpcClient(service, { baseUrl: url, tls: readTls(tls) }) : undefined;
}

function registryAdminClient<S extends Service>(service: S, deps: ClientDeps) {
  const mtls = mtlsClient(service, deps.registryMtls, deps.tls);
  if (mtls !== undefined || deps.devPlaintextRegistryAdmin !== true) return mtls;
  return createGrpcClient(service, { baseUrl: deps.registry });
}

function modelsClient<S extends Service>(service: S, url?: string, tls?: TlsFiles) {
  if (!url) return undefined;
  return createGrpcClient(service, {
    baseUrl: url,
    ...(tls && url.startsWith('https://') ? { tls: readTls(tls) } : {}),
  });
}

function computerClient(deps: ClientDeps) {
  const { computerUrl: url, tls } = deps;
  if (!url) return undefined;
  if (new URL(url).protocol === 'https:' && tls) {
    return createGrpcClient(Computer, { baseUrl: url, tls: readTls(tls) });
  }
  if (deps.devPlaintextComputer === true) return createGrpcClient(Computer, { baseUrl: url });
  throw new Error(
    'COMPUTER_URL must be https:// with GUARD_TLS_CERT/KEY/CA (mTLS); a client without mTLS is allowed only with MAGNET_INSECURE_DEV_AUTH=1',
  );
}

export function buildClients(deps: ClientDeps): Clients {
  return {
    ...registryClients(deps),
    guard: mtlsClient(PolicyGuard, deps.guardUrl, deps.tls),
    channels: registryAdminClient(ChannelLinks, deps),
    agentAdmin: registryAdminClient(AgentAdmin, deps),
    models: modelsClient(ModelGateway, deps.modelGatewayUrl, deps.tls),
    providerConnections: modelsClient(ProviderConnections, deps.modelGatewayUrl, deps.tls),
    userSecrets: modelsClient(UserSecrets, deps.modelGatewayUrl, deps.tls),
    computer: computerClient(deps),
    memoryAdmin: modelsClient(MemoryAdmin, deps.memoryEngineUrl, deps.tls),
    brainAdmin: modelsClient(BrainAdmin, deps.memoryEngineUrl, deps.tls),
    knowledgeAdmin: modelsClient(KnowledgeAdmin, deps.memoryEngineUrl, deps.tls),
    toolAdmin: modelsClient(ToolAdmin, deps.toolRegistryUrl, deps.tls),
    connectionCredentials: modelsClient(ConnectionCredentials, deps.oauthBrokerUrl, deps.tls),
    oauthFlow: modelsClient(OAuthFlow, deps.oauthBrokerUrl, deps.tls),
  };
}
