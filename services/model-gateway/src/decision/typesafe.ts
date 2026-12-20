import { z } from 'zod';
import { costMicros } from '../cost.js';
import { CATALOG_FETCH_TIMEOUT_MS } from '../provider-catalog.js';
import { staticPricing } from '../static-pricing.js';
import {
  decideSystemOne,
  optionalApiKey,
  requestJson,
  requireApiKey,
  trimSlash,
} from './systemone.js';
import type { KeyStore, SystemOneAnswer } from './systemone.js';
import { DecisionError, validateAuth, validateDecision } from './types.js';
import type { DecisionAdapter, DecisionModelOut, DecisionResult } from './types.js';

const PROVIDER = 'typesafe';

export interface TypesafeDecisionOptions {
  store: KeyStore;
  baseUrl: string;
  fetch?: typeof fetch;
}

const modelsSchema = z.object({ models: z.array(z.object({ name: z.string().min(1) })) });

function priced(model: string, a: SystemOneAnswer): DecisionResult {
  const price = staticPricing(PROVIDER, model);
  const usage = {
    inputTokens: a.inputTokens,
    outputTokens: a.outputTokens,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
  };
  const out: DecisionResult = {
    choice: a.choice,
    inputTokens: a.inputTokens,
    outputTokens: a.outputTokens,
    costUsdMicros: price === undefined ? 0 : costMicros(usage, price),
    pricingKnown: price !== undefined,
  };
  if (a.confidence !== undefined) out.confidence = a.confidence;
  return out;
}

function toModels(raw: unknown): DecisionModelOut[] {
  const parsed = modelsSchema.safeParse(raw);
  if (!parsed.success) throw new DecisionError('invalid_answer');
  return parsed.data.models.map((m) => ({
    provider: PROVIDER,
    model: m.name,
    displayName: m.name,
  }));
}

export function createTypesafeDecisionAdapter(opts: TypesafeDecisionOptions): DecisionAdapter {
  const base = trimSlash(opts.baseUrl);
  const doFetch = opts.fetch ?? fetch;
  return {
    async decide(auth, input, signal) {
      validateDecision(auth, input);
      const apiKey = await requireApiKey(opts.store, auth.userId, PROVIDER);
      const target = { fetch: doFetch, url: `${base}/v1/systemone`, apiKey };
      return priced(input.model, await decideSystemOne(target, input, signal));
    },
    async listModels(auth) {
      validateAuth(auth);
      const apiKey = await optionalApiKey(opts.store, auth.userId, PROVIDER);
      if (apiKey === undefined) return [];
      const target = { fetch: doFetch, url: `${base}/v1/models`, apiKey };
      return toModels(await requestJson(target, AbortSignal.timeout(CATALOG_FETCH_TIMEOUT_MS)));
    },
  };
}
