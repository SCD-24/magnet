import { describe, expect, it } from 'vitest';
import { canonicalize as sharedCanonicalize } from '@magnet/runtime-contracts';
import { canonicalize } from '@magnet/runtime-contracts';

describe('canonicalize', () => {
  it('is the canonicalizer platform-api shares through @magnet/runtime-contracts', () => {
    expect(canonicalize).toBe(sharedCanonicalize);
  });
});
