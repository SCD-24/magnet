import { Retrieval } from '@magnet/guard-proto';
import { createGrpcClient } from '@magnet/service-kit';
import { readFileSync } from 'node:fs';
import type { Config } from '../config.js';

export type RetrievalClient = ReturnType<typeof createGrpcClient<typeof Retrieval>>;

export type RetrievalConfig = Pick<
  Config,
  'MEMORY_ENGINE_URL' | 'MEMORY_ENGINE_TLS_CERT' | 'MEMORY_ENGINE_TLS_KEY' | 'MEMORY_ENGINE_TLS_CA'
>;

export function createRetrievalClient(config: RetrievalConfig): RetrievalClient | undefined {
  const { MEMORY_ENGINE_URL: url, MEMORY_ENGINE_TLS_CERT: cert } = config;
  const { MEMORY_ENGINE_TLS_KEY: key, MEMORY_ENGINE_TLS_CA: ca } = config;
  if (!url) return undefined;
  if (!url.startsWith('https://')) return createGrpcClient(Retrieval, { baseUrl: url });
  if (!cert || !key || !ca) throw new Error('MEMORY_ENGINE_TLS_* is required for an https:// URL');
  const tls = { cert: readFileSync(cert), key: readFileSync(key), ca: readFileSync(ca) };
  return createGrpcClient(Retrieval, { baseUrl: url, tls });
}
