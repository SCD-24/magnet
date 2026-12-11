import { describe, expect, it } from 'vitest';
import { configSchema } from '../config.js';
import {
  isValidGeminiOrigin,
  isValidGeminiModelId,
  validateGeminiOrigin,
} from './gemini-interactions-url.js';

describe('validateGeminiOrigin', () => {
  it.each([
    ['https://generativelanguage.googleapis.com', 'https://generativelanguage.googleapis.com'],
    ['https://generativelanguage.googleapis.com/', 'https://generativelanguage.googleapis.com'],
    ['http://127.0.0.1:41000', 'http://127.0.0.1:41000'],
    ['http://localhost:8080/', 'http://localhost:8080'],
    ['http://[::1]:9000', 'http://[::1]:9000'],
  ])('accepts %s', (raw, want) => {
    expect(validateGeminiOrigin(raw)).toBe(want);
  });

  it.each([
    'https://evil.example.com',
    'http://generativelanguage.googleapis.com',
    'https://generativelanguage.googleapis.com.evil.com',
    'https://evil.com/generativelanguage.googleapis.com',
    'https://generativelanguage.googleapis.com@evil.com',
    'https://user:pw@generativelanguage.googleapis.com',
    'https://generativelanguage.googleapis.com:8443',
    'https://generativelanguage.googleapis.com/v1beta',
    'https://generativelanguage.googleapis.com/?key=1',
    'https://generativelanguage.googleapis.com/#x',
    'https://api.openai.com',
    'ftp://127.0.0.1',
    'http://127.0.0.1.evil.com',
    'not a url',
    '',
  ])('refuses %j with a fixed message that does not echo it', (raw) => {
    expect(isValidGeminiOrigin(raw)).toBe(false);
    try {
      validateGeminiOrigin(raw);
      throw new Error('expected a throw');
    } catch (e) {
      expect((e as Error).message).toMatch(/^GEMINI_INTERACTIONS_BASE_URL must be/);
      if (raw.length > 3) expect((e as Error).message).not.toContain(raw);
    }
  });
});

describe('GEMINI_INTERACTIONS_BASE_URL in the gateway config', () => {
  it('defaults to Gemini and treats an empty value as unset', () => {
    expect(configSchema.parse({}).GEMINI_INTERACTIONS_BASE_URL).toBe(
      'https://generativelanguage.googleapis.com',
    );
    expect(
      configSchema.parse({ GEMINI_INTERACTIONS_BASE_URL: '' }).GEMINI_INTERACTIONS_BASE_URL,
    ).toBe('https://generativelanguage.googleapis.com');
  });

  it('accepts a loopback stub and refuses another host at startup', () => {
    expect(
      configSchema.parse({
        ALLOW_CUSTOM_PROVIDER_BASE_URLS: 'true',
        GEMINI_INTERACTIONS_BASE_URL: 'http://127.0.0.1:41999',
      }).GEMINI_INTERACTIONS_BASE_URL,
    ).toBe('http://127.0.0.1:41999');
    expect(
      configSchema.safeParse({ GEMINI_INTERACTIONS_BASE_URL: 'https://evil.example.com' }).success,
    ).toBe(false);
  });

  it('accepts google refs in the model lists and the allowlist', () => {
    const c = configSchema.parse({
      MODEL_ALLOWLIST: 'gemini:gemini-4-carbon',
      MODEL_FRONTIER: 'gemini:gemini-4-hydrogen',
    });
    expect(c.MODEL_ALLOWLIST).toEqual([{ provider: 'gemini', model: 'gemini-4-carbon' }]);
    expect(c.MODEL_FRONTIER).toEqual([{ provider: 'gemini', model: 'gemini-4-hydrogen' }]);
  });
});

describe('isValidGeminiModelId', () => {
  it.each(['gemini-4-hydrogen', 'gemini-3.5-flash-lite', 'gemini-4-carbon', 'a_b.c-1'])(
    'accepts %s',
    (m) => expect(isValidGeminiModelId(m)).toBe(true),
  );

  it.each(['', '../x', 'models/gemini', 'a:b', 'a b', 'a?b', 'a#b', 'a%2fb', '-x', 'é', 'a\nb'])(
    'refuses %j',
    (m) => expect(isValidGeminiModelId(m)).toBe(false),
  );

  it('refuses an over-long id', () => {
    expect(isValidGeminiModelId('a'.repeat(129))).toBe(false);
  });
});
