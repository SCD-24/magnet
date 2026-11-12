import { describe, expect, it } from 'vitest';
import { TOOL_RISKS, WRITE_RISKS } from './tool-catalog.js';

describe('WRITE_RISKS', () => {
  it('holds every risk class except read', () => {
    expect([...WRITE_RISKS].sort()).toEqual(TOOL_RISKS.filter((r) => r !== 'read').sort());
    expect(WRITE_RISKS.has('read')).toBe(false);
    expect([...WRITE_RISKS]).toEqual(
      expect.arrayContaining(['write-reversible', 'write-irreversible', 'spend']),
    );
  });
});
