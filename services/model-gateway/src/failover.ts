import { Code, ConnectError } from '@connectrpc/connect';
import { modelKey } from './config.js';
import type { ModelRef } from './config.js';
import { callProvider, isFailoverEligible } from './call-provider.js';
import type { Connected } from './connected.js';
import type { GenerateDeps } from './deps.js';
import type { ProviderReply, ProviderRequest } from './providers/types.js';

function cachedPricing(deps: GenerateDeps, connected: Connected, ref: ModelRef) {
  const cred = connected.get(ref.provider);
  return cred === undefined ? undefined : deps.catalog?.priceOf(ref.provider, cred, ref.model);
}

export interface Attempt {
  ref: ModelRef;
  reply: ProviderReply;
  pricing: ReturnType<typeof cachedPricing>;
  fallbackFrom: string;
  maxTokens: number;
}

function failoverPair(candidates: ModelRef[]): ModelRef[] {
  const [first, ...rest] = candidates;
  if (first === undefined) return [];
  const next = rest.find((r) => r.provider !== first.provider);
  return next === undefined ? [first] : [first, next];
}

export async function callWithFailover(
  deps: GenerateDeps,
  userId: string,
  connected: Connected,
  candidates: ModelRef[],
  build: (ref: ModelRef) => ProviderRequest,
): Promise<Attempt> {
  const [primary, fallback] = failoverPair(candidates);
  if (primary === undefined)
    throw new ConnectError('provider_not_connected', Code.FailedPrecondition);
  const attempt = async (ref: ModelRef, fallbackFrom: string): Promise<Attempt> => {
    const pricing = cachedPricing(deps, connected, ref);
    const request = build(ref);
    const reply = await callProvider(deps, userId, ref, request);
    return { ref, reply, pricing, fallbackFrom, maxTokens: request.maxTokens };
  };
  try {
    return await attempt(primary, '');
  } catch (err) {
    if (fallback === undefined || !isFailoverEligible(err)) throw err;
    const fallbackTo = modelKey(fallback);
    deps.logger.warn({ ...primary, fallbackTo }, 'model provider unavailable, failing over');
    return attempt(fallback, modelKey(primary));
  }
}
