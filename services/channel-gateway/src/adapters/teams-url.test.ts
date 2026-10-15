import { describe, expect, it } from 'vitest';
import { sameServiceUrl } from './teams-url.js';

describe('sameServiceUrl', () => {
  it('lowercases scheme and host only, ignoring a trailing slash', () => {
    expect(sameServiceUrl('HTTPS://Smba.Example.NET/emea/', 'https://smba.example.net/emea')).toBe(
      true,
    );
    expect(sameServiceUrl('https://smba.example.net/EMEA', 'https://smba.example.net/emea')).toBe(
      false,
    );
  });

  it('ignores a trailing slash before a query or fragment', () => {
    expect(
      sameServiceUrl('https://smba.example.net/EMEA/?x=1', 'https://smba.example.net/EMEA?x=1'),
    ).toBe(true);
    expect(sameServiceUrl('https://smba.example.net/a/#f', 'https://smba.example.net/a#f')).toBe(
      true,
    );
  });
});
