import { describe, expect, it } from 'vitest';
import { canonicalize as sharedCanonicalize } from '@magnet/runtime-contracts';
import { canonicalize } from './jcs.js';

const text = (v: unknown): string => new TextDecoder().decode(canonicalize(v));

describe('canonicalize', () => {
  it('is the canonicalizer platform-api shares through @magnet/runtime-contracts', () => {
    expect(canonicalize).toBe(sharedCanonicalize);
  });

  it('sorts keys by UTF-16 code units (RFC 8785 sorting example)', () => {
    const input = {
      '\u20ac': 'Euro Sign',
      '\r': 'Carriage Return',
      '\ufb33': 'Hebrew Letter Dalet With Dagesh',
      '1': 'One',
      '\u{1f600}': 'Emoji: Grinning Face',
      '\u0080': 'Control',
      '\u00f6': 'Latin Small Letter O With Diaeresis',
    };
    const keys = [...text(input).matchAll(/"((?:[^"\\]|\\.)*)":"/g)].map((m) => m[1]);
    expect(keys).toEqual(['\\r', '1', '\u0080', '\u00f6', '\u20ac', '\u{1f600}', '\ufb33']);
  });

  it('sorts nested keys and keeps array order', () => {
    expect(text({ b: [3, 1, { z: 1, a: 2 }], a: null })).toBe('{"a":null,"b":[3,1,{"a":2,"z":1}]}');
  });

  it('serialises numbers per ECMAScript', () => {
    expect(text([1e21, -0, 1e-7, 0.5, 100])).toBe('[1e+21,0,1e-7,0.5,100]');
  });

  it('escapes strings', () => {
    expect(text('a"b\\c\n\u0001')).toBe('"a\\"b\\\\c\\n\\u0001"');
  });

  it('encodes as UTF-8 bytes', () => {
    expect(canonicalize('\u20ac')).toEqual(new Uint8Array([0x22, 0xe2, 0x82, 0xac, 0x22]));
  });

  it.each([
    ['NaN', NaN],
    ['Infinity', Infinity],
    ['undefined', undefined],
    ['function', () => 1],
    ['symbol', Symbol('s')],
    ['bigint', BigInt(1)],
    ['nested undefined', { a: undefined }],
    ['lone surrogate', '\ud800'],
    ['lone surrogate key', { '\udc00': 1 }],
    // eslint-disable-next-line no-sparse-arrays
    ['sparse array', [, 1]],
    ['Date', { when: new Date(0) }],
    ['Map', new Map([['a', 1]])],
  ])('rejects %s', (_name, value) => {
    expect(() => canonicalize(value)).toThrow(TypeError);
  });
});
