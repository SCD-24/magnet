import { createClient } from '@connectrpc/connect';
import type { Client } from '@connectrpc/connect';
import { createGrpcTransport } from '@connectrpc/connect-node';
import type { DescService } from '@bufbuild/protobuf';
import type { GrpcTlsOptions } from './grpc.js';

/** Options for {@link createGrpcClient}. */
export interface GrpcClientOptions {
  baseUrl: string;
  /** mTLS material; when given, the client presents cert/key and trusts ca. */
  tls?: GrpcTlsOptions;
}

/**
 * Create a typed gRPC client over HTTP/2.
 * @param service - generated service descriptor.
 * @param options - base URL and optional mTLS material.
 */
export function createGrpcClient<S extends DescService>(
  service: S,
  options: GrpcClientOptions,
): Client<S> {
  const { baseUrl, tls } = options;
  if (tls !== undefined && !baseUrl.startsWith('https://')) {
    throw new Error('createGrpcClient: mTLS requires an https:// baseUrl');
  }
  const transport = createGrpcTransport({
    baseUrl,
    ...(tls === undefined ? {} : { nodeOptions: { cert: tls.cert, key: tls.key, ca: tls.ca } }),
  });
  return createClient(service, transport);
}
