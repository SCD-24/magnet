import { Code, ConnectError } from '@connectrpc/connect';
import type { Client } from '@connectrpc/connect';
import { Embeddings } from '@magnet/guard-proto';
import { createGrpcClient, readGrpcTls } from '@magnet/service-kit';
import type { Config } from '../config.js';

export const EMBED_DEADLINE_MS = 10_000;

export interface EmbedModel {
  readonly provider: string;
  readonly model: string;
}

export type EmbedResult =
  | { readonly kind: 'ok'; readonly vectors: number[][] }
  | { readonly kind: 'unsupported' }
  | { readonly kind: 'retry' };

export interface Embedder {
  embed(
    userId: string,
    model: EmbedModel,
    inputs: string[],
    timeoutMs?: number,
  ): Promise<EmbedResult>;
}

export type EmbeddingsClient = Pick<Client<typeof Embeddings>, 'embed'>;

function failure(err: unknown): EmbedResult {
  return ConnectError.from(err).code === Code.FailedPrecondition
    ? { kind: 'unsupported' }
    : { kind: 'retry' };
}

export function embedderOver(client: EmbeddingsClient): Embedder {
  return {
    async embed(userId, model, inputs, timeoutMs = EMBED_DEADLINE_MS) {
      try {
        const req = { userId, provider: model.provider, model: model.model, inputs };
        const res = await client.embed(req, { timeoutMs });
        const vectors = res.vectors.map((v) => [...v.values]);
        return vectors.length === inputs.length ? { kind: 'ok', vectors } : { kind: 'retry' };
      } catch (err) {
        return failure(err);
      }
    },
  };
}

export function createEmbedder(config: Config): Embedder | undefined {
  const url = config.MODEL_GATEWAY_URL;
  if (url === undefined) return undefined;
  const tls = url.startsWith('https://') ? readGrpcTls(config) : undefined;
  const client = createGrpcClient(Embeddings, {
    baseUrl: url,
    ...(tls === undefined ? {} : { tls }),
  });
  return embedderOver(client);
}
