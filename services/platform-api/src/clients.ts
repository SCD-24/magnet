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

/** Paths of the workload mTLS material. */
export type TlsFiles = { cert: string; key: string; ca: string };

/** Settings needed to build the outbound gRPC clients. */
export type ClientDeps = {
  registry: string;
  guardUrl?: string;
  /** Workload mTLS material shared by the guard and registry mTLS clients. */
  tls?: TlsFiles;
  /** Registry mTLS URL; reuses the guard workload certificate. */
  registryMtls?: string;
  /** ModelGateway gRPC URL; mTLS is used only for an https:// URL. */
  modelGatewayUrl?: string;
  /**
   * Computer Runtime gRPC URL; must be https:// with `tls` (mTLS). A client without mTLS is allowed
   * only with `devPlaintextComputer`.
   */
  computerUrl?: string;
  /** memory-engine MemoryAdmin, BrainAdmin and KnowledgeAdmin gRPC URL; mTLS is used only for an https:// URL. */
  memoryEngineUrl?: string;
  /** Tool registry ToolAdmin gRPC URL; mTLS is used only for an https:// URL. */
  toolRegistryUrl?: string;
  /** oauth-broker ConnectionCredentials and OAuthFlow URL; mTLS only for an https:// URL. */
  oauthBrokerUrl?: string;
  /**
   * Dev-only: when registry mTLS is not configured, build AgentAdmin and ChannelLinks as
   * plaintext clients on `registry`. mTLS is still preferred when configured. Must be false in
   * production.
   */
  devPlaintextRegistryAdmin?: boolean;
  /**
   * Dev-only: allow a Computer Runtime client without mTLS on `computerUrl`: h2c for an http://
   * URL, or server TLS with no client certificate for an https:// URL without `tls`. Otherwise a
   * non-mTLS computerUrl is a configuration error. Must be false in production.
   */
  devPlaintextComputer?: boolean;
};

type Service = Parameters<typeof createGrpcClient>[0];

/** The outbound gRPC clients; optional ones are undefined when unconfigured. */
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

/**
 * Read the TLS files from disk.
 * @param files - certificate, key and CA paths.
 */
function readTls(files: TlsFiles): { cert: Buffer; key: Buffer; ca: Buffer } {
  return {
    cert: readFileSync(files.cert),
    key: readFileSync(files.key),
    ca: readFileSync(files.ca),
  };
}

/**
 * Build the UserDirectory and Agents clients on REGISTRY_MTLS_URL (else REGISTRY_URL): mTLS with
 * the workload certificate for an https:// URL, plaintext for http:// (dev only).
 * @param deps - client settings.
 * @throws Error when NODE_ENV is production and the clients would be plaintext.
 */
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

/**
 * Build an mTLS client, or undefined when the URL or TLS material is absent.
 * @param service - service descriptor.
 * @param url - server URL.
 * @param tls - TLS file paths.
 */
function mtlsClient<S extends Service>(service: S, url?: string, tls?: TlsFiles) {
  return url && tls ? createGrpcClient(service, { baseUrl: url, tls: readTls(tls) }) : undefined;
}

/**
 * Build a registry admin client: mTLS when configured, else (dev only) plaintext on REGISTRY_URL.
 * @param service - service descriptor.
 * @param deps - client settings.
 */
function registryAdminClient<S extends Service>(service: S, deps: ClientDeps) {
  const mtls = mtlsClient(service, deps.registryMtls, deps.tls);
  if (mtls !== undefined || deps.devPlaintextRegistryAdmin !== true) return mtls;
  return createGrpcClient(service, { baseUrl: deps.registry });
}

/**
 * Build a client for an optional gRPC service; mTLS only for an https:// URL.
 * @param service - service descriptor.
 * @param url - service URL.
 * @param tls - TLS file paths.
 */
function modelsClient<S extends Service>(service: S, url?: string, tls?: TlsFiles) {
  if (!url) return undefined;
  return createGrpcClient(service, {
    baseUrl: url,
    ...(tls && url.startsWith('https://') ? { tls: readTls(tls) } : {}),
  });
}

/**
 * Build the Computer Runtime client: mTLS over https:// is mandatory; without mTLS only in dev.
 * @param deps - client settings.
 */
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

/**
 * Build all outbound gRPC clients.
 * @param deps - client settings.
 */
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
