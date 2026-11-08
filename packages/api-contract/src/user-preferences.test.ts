import { describe, expect, it } from 'vitest';
import { PutUserPreferences, Theme, UserPreferences } from './user-preferences.js';

describe('PutUserPreferences', () => {
  it.each(Theme.options)('accepts theme %s', (theme) => {
    expect(PutUserPreferences.safeParse({ theme }).success).toBe(true);
    expect(UserPreferences.safeParse({ theme }).success).toBe(true);
  });

  it.each([
    ['unknown key', { theme: 'dark', extra: 1 }],
    ['bad theme value', { theme: 'solarized' }],
    ['missing theme', {}],
    ['non-object', 'dark'],
    ['null', null],
  ])('rejects %s', (_name, body) => {
    expect(PutUserPreferences.safeParse(body).success).toBe(false);
  });
});
