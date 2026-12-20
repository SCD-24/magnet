import type { Flavour, OaiParams } from './openai-compat.js';
import type { ProviderRequest } from './types.js';

export function effortParams(flavour: Flavour, req: ProviderRequest): Record<string, unknown> {
  if (req.effort === undefined) return {};
  return flavour === 'openrouter'
    ? { reasoning: { effort: req.effort } }
    : { reasoning_effort: req.effort };
}

export function limitParams(flavour: Flavour, req: ProviderRequest): Partial<OaiParams> {
  if (flavour === 'openai') {
    return { max_completion_tokens: req.maxTokens, prompt_cache_key: req.prefixHash };
  }
  if (flavour === 'openrouter') {
    return { max_tokens: req.maxTokens, session_id: req.taskId || req.prefixHash };
  }
  return { max_tokens: req.maxTokens };
}
