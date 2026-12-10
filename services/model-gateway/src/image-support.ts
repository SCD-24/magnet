import type { Provider } from './config.js';

const ANTHROPIC_VISION = /^claude-/;
const OPENAI_VISION = /^(gpt-4o|gpt-4\.1|gpt-5|o3|o4)(?![a-z0-9])/;
const GEMINI_VISION = /^gemini-/;
const OPENROUTER_VENDOR = /^(?<vendor>anthropic|openai)\/(?<model>.+)$/;

/**
 * Whether a model accepts image input. Keyed on provider and model id because no catalogue
 * exposes it. Unknown models (including any OpenAI-compatible or vLLM model) return false so
 * the adapter sends the text placeholder instead of an image the provider would reject.
 *
 * @param provider - the resolved provider.
 * @param model - the resolved model id.
 * @returns true only for a known vision model family.
 */
export function supportsImageInput(provider: Provider, model: string): boolean {
  if (provider === 'anthropic') return ANTHROPIC_VISION.test(model);
  if (provider === 'openai') return OPENAI_VISION.test(model);
  if (provider === 'gemini') return GEMINI_VISION.test(model);
  const routed = OPENROUTER_VENDOR.exec(model)?.groups;
  if (routed === undefined) return false;
  const family = routed.vendor === 'anthropic' ? ANTHROPIC_VISION : OPENAI_VISION;
  return family.test(routed.model!);
}
