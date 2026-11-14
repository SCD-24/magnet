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

describe('SecretSummary fields', () => {
  it('lists a secret by its handle fields and never carries the value', () => {
    const row = {
      id: '6f1c2e3a-8b7d-4c9e-9a1b-2d3e4f5a6b7c',
      name: 'github',
      host: 'api.github.com',
      scheme: 'bearer',
      status: 'pending',
      reason: 'needed for the repo sync',
      requestedByAgent: 'agent-1',
      taskId: null,
      createdAt: '2026-11-01T10:00:00Z',
      setAt: null,
    };
    expect(SecretSummary.parse({ ...row, value: 'ghp_example' })).toEqual(row);
    expect(SecretSummary.safeParse({ ...row, status: 'active' }).success).toBe(false);
  });
});
