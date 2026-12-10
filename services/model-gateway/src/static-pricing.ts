/**
 * Static first-party price tables, USD per million tokens.
 *
 * Sources (fetched 2026-11-11):
 * - Anthropic pricing: https://platform.claude.com/docs/en/about-claude/pricing
 *   (redirected from https://docs.claude.com/en/docs/about-claude/pricing)
 * - Anthropic model ids: https://platform.claude.com/docs/en/about-claude/models/overview
 *   and https://platform.claude.com/docs/en/about-claude/models/model-ids-and-versions
 * - OpenAI pricing: https://developers.openai.com/api/docs/pricing
 *   (redirected from https://platform.openai.com/docs/pricing)
 * - Google Gemini pricing (fetched 2026-12-10): https://aistudio.google.com/docs/pricing
 *
 * claude-haiku-5-5 uses the tier for prompts up to 100,000 tokens.
 */

/** USD per one million tokens. Structurally compatible with `CatalogPricing`. */
export interface StaticPrice {
  inputPerMillion: number;
  outputPerMillion: number;
  cacheReadPerMillion?: number;
  cacheWritePerMillion?: number;
  cacheWrite1hPerMillion?: number;
}

/** Anthropic prompt-cache write TTL. */
export type StaticCacheTtl = '5m' | '1h';

interface AnthropicPrice {
  inputPerMillion: number;
  outputPerMillion: number;
  cacheReadPerMillion: number;
  cacheWrite5mPerMillion: number;
  cacheWrite1hPerMillion: number;
}

/** ISO date the price tables were fetched from the official pages. */
export const PRICES_AS_OF = '2026-11-11';

/** ISO date the TypeSafe jev price was taken. */
export const TYPESAFE_PRICES_AS_OF = '2026-11-14';

/** TypeSafe jev model ids: `jev` or `jev-<suffix>`. */
const TYPESAFE_JEV_ID = /^jev(-|$)/;
const TYPESAFE_JEV_PRICE: StaticPrice = { inputPerMillion: 0.042, outputPerMillion: 0 };

const DEFAULT_CACHE_TTL: StaticCacheTtl = '5m';
const ANTHROPIC_DATED_SUFFIX = /-\d{8}$/;
const OPENAI_DATED_SUFFIX = /-\d{4}-\d{2}-\d{2}$/;

const ANTHROPIC_PRICES: Readonly<Record<string, AnthropicPrice>> = {
  'claude-fable-5-2': {
    inputPerMillion: 8,
    outputPerMillion: 40,
    cacheReadPerMillion: 0.2,
    cacheWrite5mPerMillion: 10,
    cacheWrite1hPerMillion: 16,
  },
  'claude-fable-5-1': {
    inputPerMillion: 10,
    outputPerMillion: 50,
    cacheReadPerMillion: 0.25,
    cacheWrite5mPerMillion: 12.5,
    cacheWrite1hPerMillion: 20,
  },
  'claude-fable-5': {
    inputPerMillion: 10,
    outputPerMillion: 50,
    cacheReadPerMillion: 1,
    cacheWrite5mPerMillion: 12.5,
    cacheWrite1hPerMillion: 20,
  },
  'claude-opus-5-5': {
    inputPerMillion: 4,
    outputPerMillion: 20,
    cacheReadPerMillion: 0.2,
    cacheWrite5mPerMillion: 5,
    cacheWrite1hPerMillion: 8,
  },
  'claude-opus-5': {
    inputPerMillion: 5,
    outputPerMillion: 25,
    cacheReadPerMillion: 0.5,
    cacheWrite5mPerMillion: 6.25,
    cacheWrite1hPerMillion: 10,
  },
  'claude-opus-4-8': {
    inputPerMillion: 5,
    outputPerMillion: 25,
    cacheReadPerMillion: 0.5,
    cacheWrite5mPerMillion: 6.25,
    cacheWrite1hPerMillion: 10,
  },
  'claude-opus-4-7': {
    inputPerMillion: 5,
    outputPerMillion: 25,
    cacheReadPerMillion: 0.5,
    cacheWrite5mPerMillion: 6.25,
    cacheWrite1hPerMillion: 10,
  },
  'claude-opus-4-6': {
    inputPerMillion: 5,
    outputPerMillion: 25,
    cacheReadPerMillion: 0.5,
    cacheWrite5mPerMillion: 6.25,
    cacheWrite1hPerMillion: 10,
  },
  'claude-opus-4-5': {
    inputPerMillion: 5,
    outputPerMillion: 25,
    cacheReadPerMillion: 0.5,
    cacheWrite5mPerMillion: 6.25,
    cacheWrite1hPerMillion: 10,
  },
  'claude-opus-4-1': {
    inputPerMillion: 15,
    outputPerMillion: 75,
    cacheReadPerMillion: 1.5,
    cacheWrite5mPerMillion: 18.75,
    cacheWrite1hPerMillion: 30,
  },
  'claude-opus-4': {
    inputPerMillion: 15,
    outputPerMillion: 75,
    cacheReadPerMillion: 1.5,
    cacheWrite5mPerMillion: 18.75,
    cacheWrite1hPerMillion: 30,
  },
  'claude-sonnet-5-5': {
    inputPerMillion: 2,
    outputPerMillion: 10,
    cacheReadPerMillion: 0.1,
    cacheWrite5mPerMillion: 2.5,
    cacheWrite1hPerMillion: 4,
  },
  'claude-sonnet-5': {
    inputPerMillion: 2,
    outputPerMillion: 10,
    cacheReadPerMillion: 0.2,
    cacheWrite5mPerMillion: 2.5,
    cacheWrite1hPerMillion: 4,
  },
  'claude-sonnet-4-6': {
    inputPerMillion: 3,
    outputPerMillion: 15,
    cacheReadPerMillion: 0.3,
    cacheWrite5mPerMillion: 3.75,
    cacheWrite1hPerMillion: 6,
  },
  'claude-sonnet-4-5': {
    inputPerMillion: 3,
    outputPerMillion: 15,
    cacheReadPerMillion: 0.3,
    cacheWrite5mPerMillion: 3.75,
    cacheWrite1hPerMillion: 6,
  },
  'claude-sonnet-4': {
    inputPerMillion: 3,
    outputPerMillion: 15,
    cacheReadPerMillion: 0.3,
    cacheWrite5mPerMillion: 3.75,
    cacheWrite1hPerMillion: 6,
  },
  'claude-haiku-5-5': {
    inputPerMillion: 0.1,
    outputPerMillion: 0.5,
    cacheReadPerMillion: 0.01,
    cacheWrite5mPerMillion: 0.125,
    cacheWrite1hPerMillion: 0.2,
  },
  'claude-haiku-4-5': {
    inputPerMillion: 1,
    outputPerMillion: 5,
    cacheReadPerMillion: 0.1,
    cacheWrite5mPerMillion: 1.25,
    cacheWrite1hPerMillion: 2,
  },
};

/**
 * Google Gemini standard-tier prices (paid tier, text input; the cache price is the implicit
 * cache-read price and cache writes are not billed separately). Exact ids only, read from
 * https://aistudio.google.com/docs/pricing on 2026-12-10. Thinking tokens bill as output.
 */
const GEMINI_PRICES: Readonly<Record<string, StaticPrice>> = {
  'gemini-4-carbon': { inputPerMillion: 4, outputPerMillion: 20, cacheReadPerMillion: 0.2 },
  'gemini-4-neon': { inputPerMillion: 3, outputPerMillion: 15, cacheReadPerMillion: 0.15 },
  'gemini-4-hydrogen': { inputPerMillion: 1.5, outputPerMillion: 7.5, cacheReadPerMillion: 0.075 },
  'gemini-3.5-flash-lite': {
    inputPerMillion: 0.3,
    outputPerMillion: 2.5,
    cacheReadPerMillion: 0.03,
  },
};

/** OpenAI standard text-token prices; cached input is the cache read price. */
const OPENAI_PRICES: Readonly<Record<string, StaticPrice>> = {
  'gpt-5': { inputPerMillion: 1.25, outputPerMillion: 10, cacheReadPerMillion: 0.125 },
  'gpt-5-mini': { inputPerMillion: 0.25, outputPerMillion: 2, cacheReadPerMillion: 0.025 },
  'gpt-4o': { inputPerMillion: 2.5, outputPerMillion: 10, cacheReadPerMillion: 1.25 },
  'gpt-4o-mini': { inputPerMillion: 0.15, outputPerMillion: 0.6, cacheReadPerMillion: 0.075 },
  'gpt-4.1': { inputPerMillion: 2, outputPerMillion: 8, cacheReadPerMillion: 0.5 },
  o3: { inputPerMillion: 2, outputPerMillion: 8, cacheReadPerMillion: 0.5 },
  'o4-mini': { inputPerMillion: 1.1, outputPerMillion: 4.4, cacheReadPerMillion: 0.275 },
};

function lookup<T>(
  table: Readonly<Record<string, T>>,
  model: string,
  suffix: RegExp,
): T | undefined {
  const own = (key: string): T | undefined =>
    Object.prototype.hasOwnProperty.call(table, key) ? table[key] : undefined;
  return own(model) ?? own(model.replace(suffix, ''));
}

function toAnthropic(entry: AnthropicPrice, cacheTtl: StaticCacheTtl): StaticPrice {
  return {
    inputPerMillion: entry.inputPerMillion,
    outputPerMillion: entry.outputPerMillion,
    cacheReadPerMillion: entry.cacheReadPerMillion,
    cacheWritePerMillion:
      cacheTtl === '1h' ? entry.cacheWrite1hPerMillion : entry.cacheWrite5mPerMillion,
    cacheWrite1hPerMillion: entry.cacheWrite1hPerMillion,
  };
}

/** Every static price as a flat list, for table-wide invariants. */
export function allStaticPrices(): StaticPrice[] {
  return [
    ...Object.values(ANTHROPIC_PRICES).flatMap((entry) => [
      toAnthropic(entry, '5m'),
      toAnthropic(entry, '1h'),
    ]),
    ...Object.values(OPENAI_PRICES).map((entry) => ({ ...entry })),
    ...Object.values(GEMINI_PRICES).map((entry) => ({ ...entry })),
  ];
}

/**
 * Looks up a first-party price by exact model id, then by the id with one
 * dated suffix removed. Never prefix-matches; unknown ids and providers other
 * than `anthropic`, `openai`, `gemini` and `typesafe` (jev ids only) return undefined. For Anthropic,
 * `cacheWritePerMillion` follows `cacheTtl` (default `5m`) and `cacheWrite1hPerMillion` is
 * always the 1h write price.
 */
export function staticPricing(
  provider: string,
  model: string,
  cacheTtl: StaticCacheTtl = DEFAULT_CACHE_TTL,
): StaticPrice | undefined {
  if (provider === 'anthropic') {
    const entry = lookup(ANTHROPIC_PRICES, model, ANTHROPIC_DATED_SUFFIX);
    return entry && toAnthropic(entry, cacheTtl);
  }
  if (provider === 'openai') {
    const entry = lookup(OPENAI_PRICES, model, OPENAI_DATED_SUFFIX);
    return entry && { ...entry };
  }
  if (provider === 'gemini') {
    const entry = lookup(GEMINI_PRICES, model, /(?!)/);
    return entry && { ...entry };
  }
  if (provider === 'typesafe' && TYPESAFE_JEV_ID.test(model)) return { ...TYPESAFE_JEV_PRICE };
  return undefined;
}
