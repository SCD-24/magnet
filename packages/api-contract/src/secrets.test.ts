import { describe, expect, it } from 'vitest';
import { CreateSecretRequest } from './secrets.js';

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
