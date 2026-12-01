import { describe, expect, it } from 'vitest';
import { CreateSecretRequest, SecretSummary, UpdateSecretRoutingRequest } from './secrets.js';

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

describe('CreateSecretRequest header scheme', () => {
  const headerSecret = (header: string) => ({
    ...create('api.github.com'),
    scheme: 'header',
    header,
  });

  it.each([
    'host',
    'Content-Length',
    'TRANSFER-ENCODING',
    'Connection',
    'keep-alive',
    'TE',
    'Trailer',
    'upgrade',
    'Expect',
    'Cookie',
    'X-Execution-Token',
    'Proxy-Authorization',
    'proxy-x',
  ])('refuses the blocked header %s in any case', (header) => {
    expect(CreateSecretRequest.safeParse(headerSecret(header)).success).toBe(false);
  });

  it('accepts Authorization and X-Api-Key', () => {
    for (const header of ['Authorization', 'X-Api-Key']) {
      expect(CreateSecretRequest.safeParse(headerSecret(header)).success).toBe(true);
    }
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
      pathPrefixes: ['/repos/scd-24/magnet'],
      agentIds: ['agent-1'],
      unscopedDefault: false,
      respectExistingAuth: true,
    };
    expect(SecretSummary.parse({ ...row, value: 'ghp_example' })).toEqual(row);
    expect(SecretSummary.safeParse({ ...row, status: 'active' }).success).toBe(false);
  });
});

describe('CreateSecretRequest routing', () => {
  const base = create('api.github.com');

  it('defaults to the whole host, all agents, no default flag, no auth deference', () => {
    expect(CreateSecretRequest.parse(base)).toMatchObject({
      pathPrefixes: [],
      agentIds: [],
      unscopedDefault: false,
      respectExistingAuth: false,
    });
  });

  it('accepts routing fields', () => {
    const body = {
      ...base,
      pathPrefixes: ['/repos/scd-24/magnet/'],
      agentIds: ['a1'],
      unscopedDefault: true,
      respectExistingAuth: true,
    };
    expect(CreateSecretRequest.safeParse(body).success).toBe(true);
  });

  it.each([
    ['percent', ['/repos/a%2Fb']],
    ['dot-dot', ['/repos/../x']],
    ['empty segment', ['/repos//x']],
    ['duplicate after normalizing', ['/Repos/x', '/repos/x/']],
  ])('refuses a bad prefix: %s', (_label, pathPrefixes) => {
    expect(CreateSecretRequest.safeParse({ ...base, pathPrefixes }).success).toBe(false);
  });

  it('refuses more than 8 prefixes and accepts exactly 8', () => {
    const prefixes = (n: number) => Array.from({ length: n }, (_, i) => `/p${i}`);
    expect(CreateSecretRequest.safeParse({ ...base, pathPrefixes: prefixes(8) }).success).toBe(
      true,
    );
    expect(CreateSecretRequest.safeParse({ ...base, pathPrefixes: prefixes(9) }).success).toBe(
      false,
    );
  });

  it('refuses duplicate agent ids', () => {
    expect(CreateSecretRequest.safeParse({ ...base, agentIds: ['a', 'a'] }).success).toBe(false);
  });
});

describe('UpdateSecretRoutingRequest', () => {
  it('accepts a partial update and refuses an empty or bad one', () => {
    expect(UpdateSecretRoutingRequest.safeParse({ agentIds: [] }).success).toBe(true);
    expect(UpdateSecretRoutingRequest.safeParse({}).success).toBe(false);
    expect(UpdateSecretRoutingRequest.safeParse({ pathPrefixes: ['/a/../b'] }).success).toBe(false);
    expect(UpdateSecretRoutingRequest.safeParse({ pathPrefixes: ['/a'], extra: 1 }).success).toBe(
      false,
    );
  });
});
