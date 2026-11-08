import { describe, expect, it } from 'vitest';
import { canonicalize as sharedCanonicalize } from '@magnet/runtime-contracts';
import { canonicalize } from './jcs.js';

describe('canonicalize', () => {
  it('is the canonicalizer platform-api shares through @magnet/runtime-contracts', () => {
    expect(canonicalize).toBe(sharedCanonicalize);
  });
});
