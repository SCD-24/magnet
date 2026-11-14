import { describe, expect, it } from 'vitest';
import * as main from './index.js';

describe('model routing contract', () => {
  const tier = { provider: 'anthropic', model: 'claude-haiku-5-5', status: 'ok' };
  const routing = {
    tiers: { fast: tier, balanced: tier, deep: { ...tier, status: 'provider_disconnected' } },
    decider: { source: 'openrouter', provider: 'openrouter', model: 'some/decider' },
    allow_stronger: true,
    version: 3,
  };

  it('ModelTier is the fixed set fast, balanced, deep', () => {
    expect(main.ModelTier.safeParse('fast').success).toBe(true);
    expect(main.ModelTier.safeParse('balanced').success).toBe(true);
    expect(main.ModelTier.safeParse('deep').success).toBe(true);
    expect(main.ModelTier.safeParse('turbo').success).toBe(false);
  });

  it('ModelRouting parses tiers with per-tier status, decider, allow_stronger and version', () => {
    expect(main.ModelRouting.parse(routing)).toEqual(routing);
  });

  it('ModelRouting accepts a null decider', () => {
    expect(main.ModelRouting.safeParse({ ...routing, decider: null }).success).toBe(true);
  });

  it('ModelRouting rejects a tier status outside ok, provider_disconnected, model_unavailable', () => {
    const bad = { ...routing, tiers: { ...routing.tiers, deep: { ...tier, status: 'gone' } } };
    expect(main.ModelRouting.safeParse(bad).success).toBe(false);
    const good = {
      ...routing,
      tiers: { ...routing.tiers, deep: { ...tier, status: 'model_unavailable' } },
    };
    expect(main.ModelRouting.safeParse(good).success).toBe(true);
  });

  it('ModelRouting rejects a decider source outside typesafe, openrouter, chat', () => {
    expect(main.ModelRouting.safeParse({ ...routing, decider: { source: 'gemini' } }).success).toBe(
      false,
    );
  });

  it('ModelRouting parses empty and partial tiers; an unknown tier key is rejected', () => {
    expect(main.ModelRouting.safeParse({ ...routing, tiers: {} }).success).toBe(true);
    const partial = { ...routing, tiers: { fast: tier } };
    expect(main.ModelRouting.parse(partial)).toEqual(partial);
    expect(main.ModelRouting.safeParse({ ...routing, tiers: { turbo: tier } }).success).toBe(false);
  });

  it('ModelRouting decider carries an optional status from the tier status set', () => {
    const decider = { source: 'chat', status: 'provider_disconnected' };
    expect(main.ModelRouting.parse({ ...routing, decider }).decider).toEqual(decider);
    expect(
      main.ModelRouting.safeParse({ ...routing, decider: { source: 'chat', status: 'gone' } })
        .success,
    ).toBe(false);
  });

  it('PutModelRouting is strict, requires expected_version and refuses decider status', () => {
    const put = {
      tiers: {
        fast: { provider: 'anthropic', model: 'a' },
        balanced: { provider: 'anthropic', model: 'b' },
        deep: { provider: 'openai', model: 'c' },
      },
      decider: null,
      allow_stronger: false,
      expected_version: 2,
    };
    expect(main.PutModelRouting.parse(put)).toEqual(put);
    expect(main.PutModelRouting.safeParse({ ...put, extra: 1 }).success).toBe(false);
    expect(main.PutModelRouting.safeParse({ ...put, expected_version: undefined }).success).toBe(
      false,
    );
    expect(main.PutModelRouting.safeParse({ ...put, tiers: {} }).success).toBe(true);
    expect(
      main.PutModelRouting.safeParse({ ...put, tiers: { fast: put.tiers.fast } }).success,
    ).toBe(true);
    expect(
      main.PutModelRouting.safeParse({ ...put, decider: { source: 'chat', status: 'ok' } }).success,
    ).toBe(false);
    expect(
      main.PutModelRouting.safeParse({ ...put, tiers: { ...put.tiers, turbo: put.tiers.fast } })
        .success,
    ).toBe(false);
  });

  it('DecisionProviders lists each decision source with its connected flag', () => {
    const body = {
      providers: [
        { source: 'typesafe', connected: false },
        { source: 'openrouter', connected: true },
        { source: 'chat', connected: true },
      ],
    };
    expect(main.DecisionProviders.parse(body)).toEqual(body);
    expect(
      main.DecisionProviders.safeParse({ providers: [{ source: 'x', connected: true }] }).success,
    ).toBe(false);
  });

  it('DecisionModels lists models per source with optional pricing', () => {
    const body = {
      models: [
        {
          source: 'openrouter',
          provider: 'openrouter',
          model: 'm1',
          display_name: 'M1',
          pricing: { input_per_million: 1, output_per_million: 2 },
        },
        { source: 'typesafe', provider: 'typesafe', model: 'm2', display_name: 'M2' },
      ],
    };
    expect(main.DecisionModels.parse(body)).toEqual(body);
    expect(
      main.DecisionModels.safeParse({ models: [{ ...body.models[1], source: 'x' }] }).success,
    ).toBe(false);
  });
});
