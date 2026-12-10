import type { Flavour, OaiParams } from './openai-compat.js';
import type { ProviderRequest } from './types.js';

/**
 * The flavour's effort control: `reasoning_effort` for OpenAI (and OpenAI-compatible bases) and
 * Gemini (low, medium and high are all values its compatibility layer takes),
 * `reasoning: { effort }` for OpenRouter. The gateway sets `req.effort` only for a model the
 * catalogue marks as supporting it, so an unset effort sends nothing.
 */
export function effortParams(flavour: Flavour, req: ProviderRequest): Record<string, unknown> {
  if (req.effort === undefined) return {};
  return flavour === 'openrouter'
    ? { reasoning: { effort: req.effort } }
    : { reasoning_effort: req.effort };
}

/**
 * Token limit and cache routing key. Gemini has no sticky-routing or cache-key parameter, so it
 * gets only `max_tokens`: nothing it could reject.
 */
export function limitParams(flavour: Flavour, req: ProviderRequest): Partial<OaiParams> {
  if (flavour === 'openai') {
    return { max_completion_tokens: req.maxTokens, prompt_cache_key: req.prefixHash };
  }
  if (flavour === 'openrouter') {
    return { max_tokens: req.maxTokens, session_id: req.taskId || req.prefixHash };
  }
  return { max_tokens: req.maxTokens };
}
