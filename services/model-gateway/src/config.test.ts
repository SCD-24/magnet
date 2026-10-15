import { describe, expect, it } from 'vitest';
import { configSchema, parseModelRef } from './config.js';

describe('parseModelRef', () => {
  it('splits on the first colon and keeps the full model id', () => {
    expect(parseModelRef('openrouter:meta-llama/llama-3.1-8b:free')).toEqual({
      provider: 'openrouter',
      model: 'meta-llama/llama-3.1-8b:free',
    });
  });

  it('rejects unknown providers and missing models', () => {
    expect(() => parseModelRef('foo:bar')).toThrow(/unknown provider/);
    expect(() => parseModelRef('openai:')).toThrow(/non-empty/);
    expect(() => parseModelRef('openai')).toThrow(/non-empty/);
  });
});

describe('configSchema models', () => {
  it('applies defaults, treating empty strings as unset', () => {
    const c = configSchema.parse({ MODEL_FRONTIER: '', MODEL_ALLOWLIST: '' });
    expect(c.MODEL_FRONTIER).toEqual({ provider: 'anthropic', model: 'claude-sonnet-4-5' });
    expect(c.MODEL_CHEAP).toEqual({ provider: 'anthropic', model: 'claude-haiku-4-5' });
    expect(c.MODEL_ALLOWLIST).toEqual([]);
    expect(c.OPENAI_SECRET_PATH).toBe('secret/llm/openai');
    expect(c.OPENROUTER_SECRET_PATH).toBe('secret/llm/openrouter');
    expect(c.OPENROUTER_BASE_URL).toBe('https://openrouter.ai/api/v1');
    expect(c.ANTHROPIC_CACHE_TTL).toBe('5m');
  });

  it('parses the allowlist and cache ttl', () => {
    const c = configSchema.parse({
      MODEL_ALLOWLIST: 'openai:gpt-5, openrouter:a/b:free',
      ANTHROPIC_CACHE_TTL: '1h',
    });
    expect(c.MODEL_ALLOWLIST).toEqual([
      { provider: 'openai', model: 'gpt-5' },
      { provider: 'openrouter', model: 'a/b:free' },
    ]);
    expect(c.ANTHROPIC_CACHE_TTL).toBe('1h');
  });

  it('rejects invalid refs and ttl', () => {
    expect(configSchema.safeParse({ MODEL_CHEAP: 'bad:x' }).success).toBe(false);
    expect(configSchema.safeParse({ MODEL_FRONTIER: 'openai:' }).success).toBe(false);
    expect(configSchema.safeParse({ MODEL_ALLOWLIST: 'openai:ok,nope' }).success).toBe(false);
    expect(configSchema.safeParse({ ANTHROPIC_CACHE_TTL: '2h' }).success).toBe(false);
  });
});
