import { readFileSync } from 'node:fs';
import type { Client } from '@connectrpc/connect';
import { ChannelLinks, PolicyGuard } from '@magnet/guard-proto';
import { createGrpcClient } from '@magnet/service-kit';
import type { GrpcTlsOptions } from '@magnet/service-kit';
import type { Config } from './config.js';
import { createIngestionClient } from './ingestion.js';
import type { IngestionClient } from './ingestion.js';

/** Downstream service clients; each is absent when its URL is not configured. */
export interface Clients {
  links?: Client<typeof ChannelLinks>;
  guard?: Client<typeof PolicyGuard>;
  ingestion?: IngestionClient;
}

/**
 * Read the gateway's mTLS material from GATEWAY_TLS_* file paths.
 * @param config - parsed configuration.
 * @returns the material, or undefined unless all three paths are set.
 */
export function loadTls(config: Config): GrpcTlsOptions | undefined {
  const { GATEWAY_TLS_CERT: cert, GATEWAY_TLS_KEY: key, GATEWAY_TLS_CA: ca } = config;
  if (!cert || !key || !ca) return undefined;
  return { cert: readFileSync(cert), key: readFileSync(key), ca: readFileSync(ca) };
}

function grpcOptions(
  baseUrl: string,
  tls: GrpcTlsOptions | undefined,
): Parameters<typeof createGrpcClient>[1] {
  return baseUrl.startsWith('https://') && tls ? { baseUrl, tls } : { baseUrl };
}

/**
 * Build the downstream clients (mTLS for https URLs).
 * @param config - parsed configuration.
 * @param tls - gateway mTLS material.
 */
export function createClients(config: Config, tls: GrpcTlsOptions | undefined): Clients {
  const { REGISTRY_URL: registry, GUARD_URL: guard, INGESTION_URL: ingestion } = config;
  return {
    links: registry ? createGrpcClient(ChannelLinks, grpcOptions(registry, tls)) : undefined,
    guard: guard ? createGrpcClient(PolicyGuard, grpcOptions(guard, tls)) : undefined,
    ingestion: ingestion ? createIngestionClient(ingestion, tls) : undefined,
  };
}
