import { describe, expect, it } from 'vitest';
import { skillBaseHash } from './skill-proposals.js';

/** sha256 hex of the UTF-8 bytes, with no line-ending or Unicode normalisation. */
const VECTORS: readonly (readonly [string, string])[] = [
  ['abc', 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'],
  ['Step one.', '591588f135b7aff888a1b0d038a151835b3b582a9d69a284f6b372a984212144'],
  ['café\r\n', '7f2adbdb77890209f13a322e75d8aa13b9169722e702a2e367250125d33e8832'],
];

describe('skillBaseHash', () => {
  it.each(VECTORS)('hashes %j to the stored base hash', (text, hash) => {
    expect(skillBaseHash(text)).toBe(hash);
  });
});
