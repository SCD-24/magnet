import { readFileSync } from 'node:fs';
import { DEFAULT_MODEL } from '@magnet/api-contract/agent-defaults';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { DEFAULT_MODEL_CHEAP, DEFAULT_MODEL_FRONTIER, parseModelRef } from './config.js';
import {
  PRICES_AS_OF,
  TYPESAFE_PRICES_AS_OF,
  allStaticPrices,
  staticPricing,
} from './static-pricing.js';

describe('staticPricing', () => {
  it('prices claude-fable-5-2 from the official page for both cache lifetimes', () => {
    expect(staticPricing('anthropic', 'claude-fable-5-2', '5m')).toEqual({
      inputPerMillion: 8,
      outputPerMillion: 40,
      cacheReadPerMillion: 0.2,
      cacheWritePerMillion: 10,
      cacheWrite1hPerMillion: 16,
    });
    expect(staticPricing('anthropic', 'claude-fable-5-2', '1h')?.cacheWritePerMillion).toBe(16);
  });

  it('resolves a dated suffix on claude-fable-5-2', () => {
    expect(staticPricing('anthropic', 'claude-fable-5-2-20261101')).toEqual(
      staticPricing('anthropic', 'claude-fable-5-2'),
    );
  });

  it('has a static price for every Anthropic and OpenAI default model in the gateway config', () => {
    const refs = [...DEFAULT_MODEL_FRONTIER.split(','), ...DEFAULT_MODEL_CHEAP.split(',')]
      .map((raw) => parseModelRef(raw.trim()))
      .filter((ref) => ref.provider !== 'openrouter');
    expect(refs.length).toBeGreaterThan(0);
    for (const ref of refs) {
      expect(staticPricing(ref.provider, ref.model), `${ref.provider}:${ref.model}`).toBeDefined();
    }
  });

  it('returns the exact-match Anthropic price with the default 5m cache write', () => {
    expect(staticPricing('anthropic', 'claude-sonnet-4-5')).toEqual({
      inputPerMillion: 3,
      outputPerMillion: 15,
      cacheReadPerMillion: 0.3,
      cacheWritePerMillion: 3.75,
      cacheWrite1hPerMillion: 6,
    });
  });

  it('returns the exact-match OpenAI price', () => {
    expect(staticPricing('openai', 'gpt-5')).toEqual({
      inputPerMillion: 1.25,
      outputPerMillion: 10,
      cacheReadPerMillion: 0.125,
    });
  });

  it('resolves an Anthropic dated suffix', () => {
    expect(staticPricing('anthropic', 'claude-sonnet-4-5-20250929')).toEqual(
      staticPricing('anthropic', 'claude-sonnet-4-5'),
    );
  });

  it('resolves an OpenAI dated suffix', () => {
    expect(staticPricing('openai', 'gpt-4o-2024-08-06')).toEqual(staticPricing('openai', 'gpt-4o'));
  });

  it('does not apply one provider dated suffix pattern to the other', () => {
    expect(staticPricing('openai', 'gpt-4o-20240806')).toBeUndefined();
    expect(staticPricing('anthropic', 'claude-sonnet-4-5-2025-09-29')).toBeUndefined();
  });

  it('does not prefix-match sibling models', () => {
    expect(staticPricing('openai', 'gpt-5-mini')).not.toEqual(staticPricing('openai', 'gpt-5'));
    expect(staticPricing('anthropic', 'claude-opus-4-1-20250805')).toEqual(
      staticPricing('anthropic', 'claude-opus-4-1'),
    );
    expect(staticPricing('anthropic', 'claude-opus-4-9-20250805')).toBeUndefined();
    expect(staticPricing('openai', 'gpt-5-nano-extra')).toBeUndefined();
    expect(staticPricing('openai', 'gpt-5.9')).toBeUndefined();
    expect(staticPricing('anthropic', 'claude-unknown-9')).toBeUndefined();
  });

  it('prices jev ids at 0.042 input and 0 output under typesafe', () => {
    expect(staticPricing('typesafe', 'jev-1')).toEqual({
      inputPerMillion: 0.042,
      outputPerMillion: 0,
    });
    expect(staticPricing('typesafe', 'other-1')).toBeUndefined();
    expect(TYPESAFE_PRICES_AS_OF).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it('returns undefined for providers without a static table', () => {
    expect(staticPricing('openrouter', 'gpt-5')).toBeUndefined();
  });

  it('picks the 5m or 1h cache write price per TTL', () => {
    expect(staticPricing('anthropic', 'claude-sonnet-4-5', '5m')?.cacheWritePerMillion).toBe(3.75);
    expect(staticPricing('anthropic', 'claude-sonnet-4-5', '1h')?.cacheWritePerMillion).toBe(6);
  });

  it('returns a fresh object each call', () => {
    const first = staticPricing('openai', 'gpt-5');
    if (first) first.inputPerMillion = 999;
    expect(staticPricing('openai', 'gpt-5')?.inputPerMillion).toBe(1.25);
  });

  it('holds only finite, non-negative prices', () => {
    for (const entry of allStaticPrices()) {
      for (const value of Object.values(entry)) {
        expect(Number.isFinite(value)).toBe(true);
        expect(value).toBeGreaterThanOrEqual(0);
      }
    }
  });

  it('exposes an ISO as-of date', () => {
    expect(PRICES_AS_OF).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  describe('every model the product offers is priced', () => {
    const SERVICES_YAML = new URL('../../../deploy/services.yaml', import.meta.url);
    const refsOf = (list: unknown): ReturnType<typeof parseModelRef>[] =>
      String(list ?? '')
        .split(',')
        .map((raw) => raw.trim())
        .filter((raw) => raw !== '')
        .map(parseModelRef);
    const firstParty = (refs: ReturnType<typeof parseModelRef>[]) =>
      refs.filter((ref) => ref.provider !== 'openrouter');

    it('prices the model new agents are created with', () => {
      expect(staticPricing('anthropic', DEFAULT_MODEL.id)).toBeDefined();
    });

    it('prices every first-party model in the deployed model-gateway env', () => {
      const manifest = parse(readFileSync(SERVICES_YAML, 'utf8')) as {
        services: { name: string; env?: Record<string, unknown> }[];
      };
      const env = manifest.services.find((s) => s.name === 'model-gateway')?.env ?? {};
      const refs = firstParty(
        ['MODEL_FRONTIER', 'MODEL_CHEAP', 'MODEL_ALLOWLIST'].flatMap((key) => refsOf(env[key])),
      );
      expect(refs.length).toBeGreaterThan(0);
      for (const ref of refs) {
        expect(
          staticPricing(ref.provider, ref.model),
          `${ref.provider}:${ref.model}`,
        ).toBeDefined();
      }
    });
  });
});
