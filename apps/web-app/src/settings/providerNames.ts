import type { ModelProvider } from '../api';

const PROVIDER_NAMES: Record<ModelProvider, string> = {
  anthropic: 'Anthropic',
  openai: 'OpenAI',
  openrouter: 'OpenRouter',
  gemini: 'Google Gemini',
};

export function providerLabel(provider: string): string {
  return Object.prototype.hasOwnProperty.call(PROVIDER_NAMES, provider)
    ? PROVIDER_NAMES[provider as ModelProvider]
    : provider;
}
