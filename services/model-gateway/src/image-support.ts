import type { Provider } from './config.js';

const ANTHROPIC_VISION = /^claude-/;
const OPENAI_VISION = /^(gpt-4o|gpt-4\.1|gpt-5|o3|o4)(?![a-z0-9])/;
const GEMINI_VISION = /^gemini-/;
const OPENROUTER_VENDOR = /^(?<vendor>anthropic|openai)\/(?<model>.+)$/;

export function supportsImageInput(provider: Provider, model: string): boolean {
  if (provider === 'anthropic') return ANTHROPIC_VISION.test(model);
  if (provider === 'openai') return OPENAI_VISION.test(model);
  if (provider === 'gemini') return GEMINI_VISION.test(model);
  const routed = OPENROUTER_VENDOR.exec(model)?.groups;
  if (routed === undefined) return false;
  const family = routed.vendor === 'anthropic' ? ANTHROPIC_VISION : OPENAI_VISION;
  return family.test(routed.model!);
}
