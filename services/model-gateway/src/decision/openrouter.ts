import { decideSystemOne, optionalApiKey, requireApiKey, trimSlash } from './systemone.js';
import type { KeyStore, SystemOneAnswer } from './systemone.js';
import { MICROS_PER_USD, validateAuth, validateDecision } from './types.js';
import type { DecisionAdapter, DecisionResult } from './types.js';

const PROVIDER = 'openrouter';

export const OPENROUTER_DECISION_MODELS: readonly string[] = ['~typesafe/jev-latest'];

export interface OpenrouterDecisionOptions {
  store: KeyStore;
  baseUrl: string;
  fetch?: typeof fetch;
}

function priced(a: SystemOneAnswer): DecisionResult {
  const out: DecisionResult = {
    choice: a.choice,
    inputTokens: a.inputTokens,
    outputTokens: a.outputTokens,
    costUsdMicros: a.cost === undefined ? 0 : Math.round(a.cost * MICROS_PER_USD),
    pricingKnown: a.cost !== undefined,
  };
  if (a.confidence !== undefined) out.confidence = a.confidence;
  return out;
}

export function createOpenrouterDecisionAdapter(opts: OpenrouterDecisionOptions): DecisionAdapter {
  const url = `${trimSlash(opts.baseUrl)}/systemone`;
  const doFetch = opts.fetch ?? fetch;
  return {
    async decide(auth, input, signal) {
      validateDecision(auth, input);
      const apiKey = await requireApiKey(opts.store, auth.userId, PROVIDER);
      return priced(await decideSystemOne({ fetch: doFetch, url, apiKey }, input, signal));
    },
    async listModels(auth) {
      validateAuth(auth);
      if ((await optionalApiKey(opts.store, auth.userId, PROVIDER)) === undefined) return [];
      return OPENROUTER_DECISION_MODELS.map((m) => ({
        provider: PROVIDER,
        model: m,
        displayName: m,
      }));
    },
  };
}
