import { describe, expect, it } from 'vitest';
import {
  DECISION_PROVIDERS,
  DEFAULT_GEMINI_BASE_URL,
  PROVIDERS,
  configSchema,
  isStoredProvider,
  classDefaultLists,
  parseModelRef,
  withProviderDefaults,
} from './config.js';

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

describe('configSchema decision routing', () => {
  it('lists typesafe as the only decision provider, outside the chat providers', () => {
    expect(DECISION_PROVIDERS).toEqual(['typesafe']);
    expect(() => parseModelRef('typesafe:jev-1')).toThrow(/unknown provider/);
  });

  it('defaults the typesafe base url, decision timeout and route concurrency', () => {
    const c = configSchema.parse({ TYPESAFE_BASE_URL: '', ROUTE_DECISION_TIMEOUT_MS: '' });
    expect(c.TYPESAFE_BASE_URL).toBe('https://api.typesafe.ai');
    expect(c.ROUTE_DECISION_TIMEOUT_MS).toBe(3000);
    expect(c.ROUTE_MAX_CONCURRENCY).toBe(8);
  });

  it('parses overrides and rejects a timeout or pool below 1', () => {
    const c = configSchema.parse({
      ALLOW_CUSTOM_PROVIDER_BASE_URLS: 'true',
      TYPESAFE_BASE_URL: 'http://ts:1',
      ROUTE_DECISION_TIMEOUT_MS: '500',
      ROUTE_MAX_CONCURRENCY: '2',
    });
    expect([c.TYPESAFE_BASE_URL, c.ROUTE_DECISION_TIMEOUT_MS, c.ROUTE_MAX_CONCURRENCY]).toEqual([
      'http://ts:1',
      500,
      2,
    ]);
    expect(configSchema.safeParse({ ROUTE_DECISION_TIMEOUT_MS: '0' }).success).toBe(false);
    expect(configSchema.safeParse({ ROUTE_MAX_CONCURRENCY: '0' }).success).toBe(false);
  });
});

describe('configSchema models', () => {
  it('applies defaults, treating empty strings as unset', () => {
    const c = configSchema.parse({
      MODEL_FRONTIER: '',
      MODEL_ALLOWLIST: '',
      ANTHROPIC_CACHE_TTL_STABLE: '',
    });
    expect(c.MODEL_FRONTIER).toEqual([
      { provider: 'anthropic', model: 'claude-sonnet-4-5' },
      { provider: 'openai', model: 'gpt-5' },
      { provider: 'openrouter', model: 'anthropic/claude-sonnet-4.5' },
      { provider: 'gemini', model: 'gemini-4-carbon' },
    ]);
    expect(c.MODEL_CHEAP.at(-1)).toEqual({ provider: 'gemini', model: 'gemini-3.5-flash-lite' });
    expect(c.MODEL_CHEAP).toHaveLength(4);
    expect(c.MODEL_ALLOWLIST).toEqual([]);
    expect(c.ANTHROPIC_OAUTH_CLIENT_ID).toBe('');
    expect(c.OPENAI_OAUTH_REDIRECT_URI).toBe('http://localhost:1455/auth/callback');
    expect(c.CHATGPT_BASE_URL).toBe('https://chatgpt.com/backend-api');
    expect(c.OPENROUTER_BASE_URL).toBe('https://openrouter.ai/api/v1');
    expect(c.GEMINI_BASE_URL).toBe('https://generativelanguage.googleapis.com/v1beta/openai');
    expect(c.ANTHROPIC_CACHE_TTL).toBe('5m');
    expect(c.ANTHROPIC_CACHE_TTL_STABLE).toBe('1h');
  });

  it('parses comma lists and a single value', () => {
    const c = configSchema.parse({
      MODEL_FRONTIER: 'openai:gpt-5, anthropic:x',
      MODEL_CHEAP: 'openai:m',
    });
    expect(c.MODEL_FRONTIER.map((r) => r.provider)).toEqual(['openai', 'anthropic']);
    expect(c.MODEL_CHEAP).toEqual([{ provider: 'openai', model: 'm' }]);
  });

  it('parses the allowlist and cache ttl', () => {
    const c = configSchema.parse({
      MODEL_ALLOWLIST: 'openai:gpt-5, openrouter:a/b:free',
      ANTHROPIC_CACHE_TTL: '1h',
      ANTHROPIC_CACHE_TTL_STABLE: '5m',
    });
    expect(c.MODEL_ALLOWLIST).toEqual([
      { provider: 'openai', model: 'gpt-5' },
      { provider: 'openrouter', model: 'a/b:free' },
    ]);
    expect(c.ANTHROPIC_CACHE_TTL).toBe('1h');
    expect(c.ANTHROPIC_CACHE_TTL_STABLE).toBe('5m');
  });

  it('defaults the intent judge pool to 8 and rejects a pool below 1', () => {
    expect(configSchema.parse({}).INTENT_JUDGE_MAX_CONCURRENCY).toBe(8);
    expect(
      configSchema.parse({ INTENT_JUDGE_MAX_CONCURRENCY: '' }).INTENT_JUDGE_MAX_CONCURRENCY,
    ).toBe(8);
    expect(
      configSchema.parse({ INTENT_JUDGE_MAX_CONCURRENCY: '3' }).INTENT_JUDGE_MAX_CONCURRENCY,
    ).toBe(3);
    expect(configSchema.safeParse({ INTENT_JUDGE_MAX_CONCURRENCY: '0' }).success).toBe(false);
  });

  it('defaults the stream idle timeout to 120000 and parses an override', () => {
    expect(configSchema.parse({}).MODEL_STREAM_IDLE_TIMEOUT_MS).toBe(120000);
    expect(
      configSchema.parse({ MODEL_STREAM_IDLE_TIMEOUT_MS: '5000' }).MODEL_STREAM_IDLE_TIMEOUT_MS,
    ).toBe(5000);
  });

  it('rejects invalid refs and ttl', () => {
    expect(configSchema.safeParse({ MODEL_CHEAP: 'bad:x' }).success).toBe(false);
    expect(configSchema.safeParse({ MODEL_FRONTIER: 'openai:' }).success).toBe(false);
    expect(configSchema.safeParse({ MODEL_ALLOWLIST: 'openai:ok,nope' }).success).toBe(false);
    expect(configSchema.safeParse({ ANTHROPIC_CACHE_TTL: '2h' }).success).toBe(false);
    expect(configSchema.safeParse({ ANTHROPIC_CACHE_TTL_STABLE: '2h' }).success).toBe(false);
  });
});

describe('gemini provider config', () => {
  it('is a chat provider, parsed in model refs', () => {
    expect(PROVIDERS).toContain('gemini');
    expect(parseModelRef('gemini:gemini-3.5-flash-lite')).toEqual({
      provider: 'gemini',
      model: 'gemini-3.5-flash-lite',
    });
    expect(isStoredProvider('gemini')).toBe(true);
  });

  it('treats an empty GEMINI_BASE_URL as the default', () => {
    expect(configSchema.parse({ GEMINI_BASE_URL: '' }).GEMINI_BASE_URL).toBe(
      DEFAULT_GEMINI_BASE_URL,
    );
  });

  it('pins GEMINI_BASE_URL to Google by default', () => {
    expect(
      configSchema.parse({
        GEMINI_BASE_URL: 'https://generativelanguage.googleapis.com/v1beta/openai/',
      }).GEMINI_BASE_URL,
    ).toBe('https://generativelanguage.googleapis.com/v1beta/openai/');
  });

  it.each([
    'https://gw.example.com/v1beta/openai',
    'https://generativelanguage.googleapis.com.evil.example/v1beta/openai',
    'https://generativelanguage.googleapis.com:8443/v1beta/openai',
    'http://generativelanguage.googleapis.com/v1beta/openai',
    'http://127.0.0.1:4000/v1beta/openai',
    'https://user:hunter2@generativelanguage.googleapis.com/v1beta/openai',
    'https://generativelanguage.googleapis.com/openai?key=hunter2',
    'https://generativelanguage.googleapis.com/openai#hunter2',
    'file:///etc/passwd',
    'not a url',
  ])('refuses GEMINI_BASE_URL %s without the override, without echoing it', (GEMINI_BASE_URL) => {
    const r = configSchema.safeParse({ GEMINI_BASE_URL });
    expect(r.success).toBe(false);
    const text = JSON.stringify(r.error?.issues);
    expect(text).toContain('GEMINI_BASE_URL');
    expect(text).toContain('ALLOW_CUSTOM_PROVIDER_BASE_URLS');
    expect(text).not.toContain('hunter2');
    expect(text).not.toContain('evil.example');
  });

  it.each([
    'https://generativelanguage.googleapis.com/v1beta/openai',
    'http://127.0.0.1:4000/v1beta/openai',
    'http://localhost:4000/v1beta/openai',
  ])('accepts GEMINI_BASE_URL %s with the override (Google or loopback)', (GEMINI_BASE_URL) => {
    const c = configSchema.parse({ ALLOW_CUSTOM_PROVIDER_BASE_URLS: 'true', GEMINI_BASE_URL });
    expect(c.GEMINI_BASE_URL).toBe(GEMINI_BASE_URL);
  });

  it.each(['GEMINI_BASE_URL', 'GEMINI_INTERACTIONS_BASE_URL'])(
    'keeps %s pinned to Google with the override: a non-loopback custom host is refused',
    (key) => {
      for (const bad of [
        'https://gw.example.com',
        'http://gemini-proxy.internal:8080',
        'http://10.0.0.5:4000',
        'https://generativelanguage.googleapis.com.evil.example',
      ]) {
        const r = configSchema.safeParse({ ALLOW_CUSTOM_PROVIDER_BASE_URLS: 'true', [key]: bad });
        expect(r.success, bad).toBe(false);
        expect(JSON.stringify(r.error?.issues)).toContain(key);
      }
    },
  );

  it.each([
    'https://user:hunter2@gw.example.com/openai',
    'https://gw.example.com/openai?key=hunter2',
    'https://gw.example.com/openai#hunter2',
    'http://gw.example.com/openai',
    'file:///etc/passwd',
    'not a url',
  ])('still refuses GEMINI_BASE_URL %s with the override', (GEMINI_BASE_URL) => {
    const r = configSchema.safeParse({ ALLOW_CUSTOM_PROVIDER_BASE_URLS: 'true', GEMINI_BASE_URL });
    expect(r.success).toBe(false);
    expect(JSON.stringify(r.error?.issues)).not.toContain('hunter2');
  });

  it.each([
    'ANTHROPIC_BASE_URL',
    'OPENAI_BASE_URL',
    'OPENROUTER_BASE_URL',
    'CHATGPT_BASE_URL',
    'TYPESAFE_BASE_URL',
  ])('validates %s: public https only without the override', (key) => {
    expect(configSchema.safeParse({ [key]: 'https://llm.example.com/x' }).success).toBe(true);
    for (const bad of [
      'http://llm.example.com/x',
      'https://user:hunter2@llm.example.com/x',
      'https://llm.example.com/x?k=hunter2',
      'https://localhost:8443',
      'https://127.0.0.1',
      'https://10.0.0.5',
      'https://169.254.169.254/latest',
      'https://metadata.google.internal',
      'https://[::1]',
      'https://vault',
    ]) {
      const r = configSchema.safeParse({ [key]: bad });
      expect(r.success, bad).toBe(false);
      const text = JSON.stringify(r.error?.issues);
      expect(text).toContain(key);
      expect(text).not.toContain('hunter2');
    }
  });

  it('lets the override point every provider at a private or loopback host', () => {
    const c = configSchema.parse({
      ALLOW_CUSTOM_PROVIDER_BASE_URLS: '1',
      ANTHROPIC_BASE_URL: 'http://127.0.0.1:9001',
      OPENAI_BASE_URL: 'http://vllm.internal:8000',
      OPENROUTER_BASE_URL: 'https://10.1.2.3/api/v1',
      CHATGPT_BASE_URL: 'http://localhost:9003',
      TYPESAFE_BASE_URL: 'http://ts:1',
    });
    expect(c.OPENAI_BASE_URL).toBe('http://vllm.internal:8000');
  });

  it('leaves the override off unless it is true or 1', () => {
    expect(configSchema.parse({}).ALLOW_CUSTOM_PROVIDER_BASE_URLS).toBe(false);
    expect(
      configSchema.parse({ ALLOW_CUSTOM_PROVIDER_BASE_URLS: '' }).ALLOW_CUSTOM_PROVIDER_BASE_URLS,
    ).toBe(false);
    expect(
      configSchema.parse({ ALLOW_CUSTOM_PROVIDER_BASE_URLS: 'yes' })
        .ALLOW_CUSTOM_PROVIDER_BASE_URLS,
    ).toBe(false);
    expect(
      configSchema.parse({ ALLOW_CUSTOM_PROVIDER_BASE_URLS: 'true' })
        .ALLOW_CUSTOM_PROVIDER_BASE_URLS,
    ).toBe(true);
  });

  it('accepts every shipped default without the override', () => {
    expect(configSchema.safeParse({}).success).toBe(true);
  });

  it('needs the override for a loopback GEMINI_INTERACTIONS_BASE_URL (a test stub)', () => {
    const url = 'http://127.0.0.1:41999';
    const r = configSchema.safeParse({ GEMINI_INTERACTIONS_BASE_URL: url });
    expect(r.success).toBe(false);
    expect(JSON.stringify(r.error?.issues)).toContain('ALLOW_CUSTOM_PROVIDER_BASE_URLS');
    expect(
      configSchema.parse({
        ALLOW_CUSTOM_PROVIDER_BASE_URLS: 'true',
        GEMINI_INTERACTIONS_BASE_URL: url,
      }).GEMINI_INTERACTIONS_BASE_URL,
    ).toBe(url);
  });
});

describe('class defaults cover every provider', () => {
  const only = (list: string) => configSchema.parse({ MODEL_FRONTIER: list, MODEL_CHEAP: list });

  it('adds the shipped default of each provider an operator list omits, after the listed ones', () => {
    const { frontier, cheap } = classDefaultLists(only('anthropic:custom'));
    expect(frontier[0]).toEqual({ provider: 'anthropic', model: 'custom' });
    expect(frontier.map((r) => r.provider)).toEqual([
      'anthropic',
      'openai',
      'openrouter',
      'gemini',
    ]);
    expect(cheap.at(-1)).toEqual({ provider: 'gemini', model: 'gemini-3.5-flash-lite' });
  });

  it('leaves a list that already names every provider unchanged', () => {
    const c = configSchema.parse({});
    expect(classDefaultLists(c)).toEqual({ frontier: c.MODEL_FRONTIER, cheap: c.MODEL_CHEAP });
  });

  it('does not duplicate a provider or add a second entry for it', () => {
    const list = [parseModelRef('gemini:a'), parseModelRef('gemini:b')];
    const built = [parseModelRef('gemini:c'), parseModelRef('openai:d'), parseModelRef('openai:e')];
    expect(withProviderDefaults(list, built)).toEqual([...list, parseModelRef('openai:d')]);
  });
});
