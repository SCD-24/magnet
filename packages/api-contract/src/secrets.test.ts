import { describe, expect, it } from 'vitest';
import { CreateSecretRequest, SecretSummary } from './secrets.js';

const MAX_LABEL_LENGTH = 63;
const MAX_HOST_LENGTH = 128;
const HOST_TAIL = '.c';

/** A valid DNS host of exactly `total` characters, so only its length can make it invalid. */
const hostOfLength = (total: number): string =>
  `${'a'.repeat(MAX_LABEL_LENGTH)}.${'b'.repeat(total - MAX_LABEL_LENGTH - HOST_TAIL.length - 1)}${HOST_TAIL}`;

const create = (host: string) => ({
  name: 'github',
  host,
  scheme: 'bearer',
  value: 'fake-secret-value-123',
});

describe('CreateSecretRequest host length', () => {
  it('accepts a host of exactly the egress handle limit', () => {
    const host = hostOfLength(MAX_HOST_LENGTH);
    expect(host).toHaveLength(MAX_HOST_LENGTH);
    expect(CreateSecretRequest.safeParse(create(host)).success).toBe(true);
  });

  it('refuses a host one character over the limit', () => {
    const host = hostOfLength(MAX_HOST_LENGTH + 1);
    expect(host).toHaveLength(MAX_HOST_LENGTH + 1);
    expect(CreateSecretRequest.safeParse(create(host)).success).toBe(false);
  });
});

describe('SecretSummary id', () => {
  it('accepts any 8-4-4-4-12 hex id, as zod 3 uuid() did, even without RFC version bits', () => {
    for (const id of [
      '123e4567-e89b-02d3-0456-426614174000',
      '00000000-0000-0000-0000-000000000000',
    ]) {
      expect(SecretSummary.shape.id.parse(id)).toBe(id);
    }
  });

  it('rejects a non-uuid with the zod 3 message', () => {
    const res = SecretSummary.shape.id.safeParse('123e4567e89b12d3a456426614174000');
    expect(res.success ? [] : res.error.issues.map((i) => i.message)).toEqual(['Invalid uuid']);
  });
});
