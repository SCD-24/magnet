import { BrainLookup } from '@magnet/guard-proto';
import { createGrpcClient } from '@magnet/service-kit';
import type { GrpcTlsOptions } from '@magnet/service-kit';

export type BrainClient = ReturnType<typeof createGrpcClient<typeof BrainLookup>>;

export interface BrainClientOptions {
  url: string;
  tls?: GrpcTlsOptions;
}

export function createBrainClient({ url, tls }: BrainClientOptions): BrainClient {
  if (!url.startsWith('https://')) return createGrpcClient(BrainLookup, { baseUrl: url });
  if (tls === undefined) throw new Error('MEMORY_ENGINE_TLS_* is required for an https:// URL');
  return createGrpcClient(BrainLookup, { baseUrl: url, tls });
}
