import { describe, expect, it } from 'vitest';
import { ModelProviderAuthMode, PutModelProviderAuthMode } from './index.js';

describe('PutModelProviderAuthMode', () => {
  it.each(ModelProviderAuthMode.options)('accepts authMode %s', (authMode) => {
    expect(PutModelProviderAuthMode.safeParse({ authMode }).success).toBe(true);
  });

  it('offers exactly api_key and subscription', () => {
    expect(ModelProviderAuthMode.options).toEqual(['api_key', 'subscription']);
  });

  it.each([
    ['unknown mode', { authMode: 'oauth' }],
    ['extra key', { authMode: 'api_key', userId: 'evil' }],
    ['missing mode', {}],
    ['non-object', 'api_key'],
    ['null', null],
  ])('rejects %s', (_name, body) => {
    expect(PutModelProviderAuthMode.safeParse(body).success).toBe(false);
  });
});
