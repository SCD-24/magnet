/**
 * The model gateway's Embeddings client. A call either returns one vector per input, is
 * `unsupported` for this user (no credentials, or the provider has no embeddings), or is to be
 * retried on a later run.
 */
import { Code, ConnectError } from '@connectrpc/connect';
import type { Client } from '@connectrpc/connect';
import { Embeddings } from '@magnet/guard-proto';
import { createGrpcClient, readGrpcTls } from '@magnet/service-kit';
import type { Config } from '../config.js';

/** Deadline of one embed call (ms). */
export const EMBED_DEADLINE_MS = 10_000;

/** The provider and model a call embeds with. */
export interface EmbedModel {
  readonly provider: string;
  readonly model: string;
}

/** Outcome of one embed call. */
export type EmbedResult =
  | { readonly kind: 'ok'; readonly vectors: number[][] }
  | { readonly kind: 'unsupported' }
  | { readonly kind: 'retry' };

/** Sends texts to the user's embedding model. */
export interface Embedder {
  embed(
    userId: string,
    model: EmbedModel,
    inputs: string[],
    timeoutMs?: number,
  ): Promise<EmbedResult>;
}

/** The part of the Embeddings client an embedder calls. */
export type EmbeddingsClient = Pick<Client<typeof Embeddings>, 'embed'>;

/**
 * Map a failed call: FailedPrecondition is `unsupported`, anything else `retry`.
 * @param err - what the call threw.
 * @returns the outcome.
 */
function failure(err: unknown): EmbedResult {
  return ConnectError.from(err).code === Code.FailedPrecondition
    ? { kind: 'unsupported' }
    : { kind: 'retry' };
}

/**
 * An embedder over an Embeddings client. A reply without exactly one vector per input is `retry`.
 * @param client - the Embeddings client.
 * @returns the embedder.
 */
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

/**
 * The embedder of this service: the model gateway at MODEL_GATEWAY_URL, with mTLS from the
 * service's GRPC_TLS_* trio when the URL is https:// and the trio is set.
 * @param config - parsed memory-engine configuration.
 * @returns the embedder, or undefined when MODEL_GATEWAY_URL is unset.
 */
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
