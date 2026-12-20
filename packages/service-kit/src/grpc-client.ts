import { createClient } from '@connectrpc/connect';
import type { Client } from '@connectrpc/connect';
import { createGrpcTransport } from '@connectrpc/connect-node';
import type { DescService } from '@bufbuild/protobuf';
import type { GrpcTlsOptions } from './grpc.js';

export interface GrpcClientOptions {
  baseUrl: string;
  tls?: GrpcTlsOptions;
}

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
