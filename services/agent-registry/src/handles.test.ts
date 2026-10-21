import { describe, expect, it } from 'vitest';
import { ConnectError } from '@connectrpc/connect';
import { normalizeHandle } from './handles.js';

describe('normalizeHandle', () => {
  it('lowercases and validates', () => {
    expect(normalizeHandle('@Abc-12')).toBe('@abc-12');
    for (const bad of ['abc', '@a', '@-ab', '@ab-', '@a_b', `@${'a'.repeat(40)}`]) {
      expect(() => normalizeHandle(bad)).toThrow(ConnectError);
    }
  });
});
