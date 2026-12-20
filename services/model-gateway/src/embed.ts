import { Code, ConnectError } from '@connectrpc/connect';
import type { ConnectRouter } from '@connectrpc/connect';
import { Embeddings } from '@magnet/guard-proto';
import type { EmbedRequest } from '@magnet/guard-proto';
import { invalidArgument, requireCaller } from '@magnet/service-kit';
import { withProviderCredential } from './call-provider.js';
import { MODEL_GATEWAY_CALLERS } from './callers.js';
import { PROVIDERS } from './config.js';
import type { ModelRef, Provider } from './config.js';
import { CACHED_MISS, loadConnections } from './connected.js';
import { adapterFor, isUserId } from './deps.js';
import type { GenerateDeps } from './deps.js';
import type { EmbedReply, ProviderAdapter, ProviderAuth } from './providers/types.js';

export const MAX_EMBED_MODEL_CHARS = 200;
export const MAX_EMBED_INPUTS = 64;
export const MAX_EMBED_INPUT_CHARS = 8000;

const failed = (reason: string): ConnectError => new ConnectError(reason, Code.FailedPrecondition);

function validate(req: EmbedRequest): ModelRef {
  if (!isUserId(req.userId)) throw invalidArgument('user_id must be a ULID');
  if (!(PROVIDERS as readonly string[]).includes(req.provider)) {
    throw invalidArgument('provider is not supported');
  }
  if (req.model.length === 0 || req.model.length > MAX_EMBED_MODEL_CHARS) {
    throw invalidArgument(`model must be 1..${MAX_EMBED_MODEL_CHARS} characters`);
  }
  if (req.inputs.length === 0 || req.inputs.length > MAX_EMBED_INPUTS) {
    throw invalidArgument(`inputs must hold 1..${MAX_EMBED_INPUTS} texts`);
  }
  if (req.inputs.some((t) => t.length === 0 || t.length > MAX_EMBED_INPUT_CHARS)) {
    throw invalidArgument(`each input must be 1..${MAX_EMBED_INPUT_CHARS} characters`);
  }
  return { provider: req.provider as Provider, model: req.model };
}

async function requireEmbeddable(deps: GenerateDeps, userId: string, provider: Provider) {
  const connected = await loadConnections(deps, userId, [provider], CACHED_MISS);
  const cred = connected.get(provider);
  if (cred === undefined) throw failed('no_credentials');
  if (cred.kind !== 'api_key' || adapterFor(deps.adapters, provider, cred).embed === undefined) {
    throw failed('embeddings_unsupported');
  }
}

function embedOnce(adapter: ProviderAdapter, auth: ProviderAuth, model: string, inputs: string[]) {
  if (adapter.embed === undefined || auth.kind !== 'api_key') {
    return Promise.reject(failed('embeddings_unsupported'));
  }
  return adapter.embed(auth, { model, inputs });
}

function logComplete(deps: GenerateDeps, userId: string, ref: ModelRef, reply: EmbedReply) {
  const dimensions = reply.vectors[0]?.length ?? 0;
  const count = reply.vectors.length;
  const meta = { userId, ...ref, count, dimensions, inputTokens: reply.inputTokens };
  deps.logger.info(meta, 'embed complete');
  return dimensions;
}

export function createEmbed(deps: GenerateDeps) {
  return async (req: EmbedRequest) => {
    const ref = validate(req);
    await requireEmbeddable(deps, req.userId, ref.provider);
    const reply = await withProviderCredential(deps, req.userId, ref, (adapter, auth) =>
      embedOnce(adapter, auth, ref.model, req.inputs),
    );
    const dimensions = logComplete(deps, req.userId, ref, reply);
    return {
      vectors: reply.vectors.map((values) => ({ values })),
      dimensions,
      inputTokens: BigInt(reply.inputTokens),
    };
  };
}

export function registerEmbeddings(router: ConnectRouter, deps: GenerateDeps): void {
  const allowed = { ...MODEL_GATEWAY_CALLERS, ...deps.callers }.embed;
  const embed = createEmbed(deps);
  router.service(Embeddings, {
    embed: async (req, ctx) => {
      requireCaller(ctx, allowed);
      return embed(req);
    },
  });
}
