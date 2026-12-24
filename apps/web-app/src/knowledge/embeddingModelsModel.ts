import {
  EMBEDDING_PROVIDERS,
  type EmbeddingModelOption,
  type EmbeddingProvider,
} from '@magnet/api-contract/retrieval';

const THOUSAND = 1000;
const MAX_VISIBLE_MODELS = 50;
const MAX_PRICE_FRACTION_DIGITS = 4;

const usdFormat = new Intl.NumberFormat('en-US', {
  style: 'currency',
  currency: 'USD',
  maximumFractionDigits: MAX_PRICE_FRACTION_DIGITS,
});

export const FALLBACK_EMBEDDING_MODELS: Record<EmbeddingProvider, EmbeddingModelOption[]> = {
  openai: [
    {
      provider: 'openai',
      model: 'text-embedding-3-small',
      display_name: 'text-embedding-3-small',
      context_length: 8191,
    },
    {
      provider: 'openai',
      model: 'text-embedding-3-large',
      display_name: 'text-embedding-3-large',
      context_length: 8191,
    },
    {
      provider: 'openai',
      model: 'text-embedding-ada-002',
      display_name: 'text-embedding-ada-002',
      context_length: 8191,
    },
  ],
  openrouter: [
    {
      provider: 'openrouter',
      model: 'openai/text-embedding-3-small',
      display_name: 'OpenAI: Text Embedding 3 Small',
      context_length: 8191,
    },
    {
      provider: 'openrouter',
      model: 'openai/text-embedding-3-large',
      display_name: 'OpenAI: Text Embedding 3 Large',
      context_length: 8191,
    },
    {
      provider: 'openrouter',
      model: 'google/gemini-embedding-001',
      display_name: 'Google: Gemini Embedding 001',
    },
  ],
  gemini: [
    {
      provider: 'gemini',
      model: 'gemini-embedding-001',
      display_name: 'Gemini Embedding 001',
    },
    {
      provider: 'gemini',
      model: 'text-embedding-004',
      display_name: 'Text Embedding 004',
    },
  ],
};

export function isEmbeddingProvider(provider: string): provider is EmbeddingProvider {
  return (EMBEDDING_PROVIDERS as readonly string[]).includes(provider);
}

export function optionsForProvider(
  live: EmbeddingModelOption[],
  provider: string,
  loading: boolean,
): { options: EmbeddingModelOption[]; usingFallback: boolean } {
  const matched = live.filter((m) => m.provider === provider);
  if (matched.length > 0) return { options: matched, usingFallback: false };
  if (!loading && isEmbeddingProvider(provider)) {
    return { options: FALLBACK_EMBEDDING_MODELS[provider], usingFallback: true };
  }
  return { options: [], usingFallback: false };
}

export function filterEmbeddingOptions(
  options: EmbeddingModelOption[],
  query: string,
): { shown: EmbeddingModelOption[]; hidden: number } {
  const tokens = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const matched =
    tokens.length === 0
      ? options
      : options.filter((opt) => {
          const text = `${opt.display_name} ${opt.model}`.toLowerCase();
          return tokens.every((t) => text.includes(t));
        });
  return {
    shown: matched.slice(0, MAX_VISIBLE_MODELS),
    hidden: Math.max(0, matched.length - MAX_VISIBLE_MODELS),
  };
}

function formatContext(length?: number): string | undefined {
  if (length === undefined) return undefined;
  return `${length >= THOUSAND ? `${Math.round(length / THOUSAND)}k` : length} context`;
}

function formatPrice(option: EmbeddingModelOption): string | undefined {
  if (option.pricing === undefined) return undefined;
  return `${usdFormat.format(option.pricing.input_per_million)} / 1M`;
}

export function formatEmbeddingDetail(option: EmbeddingModelOption): string {
  const parts: string[] = [];
  if (option.display_name !== option.model) parts.push(option.model);
  const ctx = formatContext(option.context_length);
  if (ctx !== undefined) parts.push(ctx);
  const price = formatPrice(option);
  if (price !== undefined) parts.push(price);
  return parts.join(' · ');
}

export function nextOptionIndex(key: string, active: number, count: number): number | null {
  if (count === 0) return null;
  const last = count - 1;
  const moves: Record<string, number> = {
    ArrowDown: Math.min(active + 1, last),
    ArrowUp: Math.max(active - 1, 0),
    Home: 0,
    End: last,
  };
  return key in moves ? moves[key] : null;
}
