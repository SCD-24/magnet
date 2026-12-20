export interface StaticPrice {
  inputPerMillion: number;
  outputPerMillion: number;
  cacheReadPerMillion?: number;
  cacheWritePerMillion?: number;
  cacheWrite1hPerMillion?: number;
}

export type StaticCacheTtl = '5m' | '1h';

interface AnthropicPrice {
  inputPerMillion: number;
  outputPerMillion: number;
  cacheReadPerMillion: number;
  cacheWrite5mPerMillion: number;
  cacheWrite1hPerMillion: number;
}

export const PRICES_AS_OF = '2026-11-11';

export const TYPESAFE_PRICES_AS_OF = '2026-11-14';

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
