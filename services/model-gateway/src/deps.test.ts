import { describe, expect, it } from 'vitest';
import { isUserId } from './deps.js';

describe('isUserId', () => {
  it('accepts a valid user ULID', () => {
    expect(isUserId('01HZX3K8M2N4P5Q6R7S8T9V0WX')).toBe(true);
  });

  it('rejects the reserved system user id', () => {
    expect(isUserId('00000000000000000000000000')).toBe(false);
  });

  it('rejects a non-ULID string', () => {
    expect(isUserId('not-a-ulid')).toBe(false);
  });

  it('rejects a lowercase ULID', () => {
    expect(isUserId('01hzx3k8m2n4p5q6r7s8t9v0wx')).toBe(false);
  });

  it('rejects the empty string', () => {
    expect(isUserId('')).toBe(false);
  });
});
