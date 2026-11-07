import { BrainLookup } from '@magnet/guard-proto';
import { createGrpcClient } from '@magnet/service-kit';
import type { GrpcTlsOptions } from '@magnet/service-kit';

/** Typed BrainLookup client (memory-engine). */
export type BrainClient = ReturnType<typeof createGrpcClient<typeof BrainLookup>>;

/** Options for {@link createBrainClient}. */
export interface BrainClientOptions {
  /** MEMORY_ENGINE_URL. */
  url: string;
  /** mTLS material; read only when the URL is https://. */
  tls?: GrpcTlsOptions;
}

/**
 * BrainLookup client over mTLS for an https:// URL; plaintext for http:// (the Compose dev mode).
 * @param options - memory-engine URL and the mTLS material.
 * @returns the client.
 * @throws when the URL is https:// and no mTLS material is given.
 */
export function createBrainClient({ url, tls }: BrainClientOptions): BrainClient {
  if (!url.startsWith('https://')) return createGrpcClient(BrainLookup, { baseUrl: url });
  if (tls === undefined) throw new Error('MEMORY_ENGINE_TLS_* is required for an https:// URL');
  return createGrpcClient(BrainLookup, { baseUrl: url, tls });
}
