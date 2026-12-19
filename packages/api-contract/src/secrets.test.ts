import { describe, expect, it } from 'vitest';
import {
  CreateSecretRequest,
  SECRET_MIN_SECRET_VALUE_LENGTH,
  SecretSummary,
  SetSecretValueRequest,
  UpdateSecretRoutingRequest,
} from './secrets.js';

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
      askEachTime: false,
      allowUnattended: false,
      injections: [],
    };
    expect(SecretSummary.parse({ ...row, value: 'ghp_example' })).toEqual(row);
    expect(SecretSummary.safeParse({ ...row, status: 'active' }).success).toBe(false);
  });

  it('lists the header names and secret flags of a headers secret, never a value', () => {
    const injection = { in: 'header', name: 'X-Api-Key', secret: true };
    const shape = SecretSummary.shape.injections;
    expect(shape.parse([{ ...injection, value: 'fake-secret-value-123' }])).toEqual([injection]);
    expect(shape.safeParse([{ ...injection, in: 'query' }]).success).toBe(false);
    expect(SecretSummary.shape.scheme.parse('headers')).toBe('headers');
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

  it('accepts askEachTime alone, and only as a boolean', () => {
    expect(UpdateSecretRoutingRequest.safeParse({ askEachTime: true }).success).toBe(true);
    expect(UpdateSecretRoutingRequest.safeParse({ askEachTime: false }).success).toBe(true);
    expect(UpdateSecretRoutingRequest.safeParse({ askEachTime: 'true' }).success).toBe(false);
    expect(UpdateSecretRoutingRequest.safeParse({ askEachTime: null }).success).toBe(false);
  });

  it('still refuses an unknown key next to askEachTime', () => {
    expect(UpdateSecretRoutingRequest.safeParse({ askEachTime: true, extra: 1 }).success).toBe(
      false,
    );
  });

  it('is not a field of the create request', () => {
    const body = create('api.github.com');
    expect(CreateSecretRequest.safeParse(body).success).toBe(true);
    expect(CreateSecretRequest.safeParse({ ...body, askEachTime: true }).success).toBe(false);
    expect(CreateSecretRequest.safeParse({ ...body, allowUnattended: true }).success).toBe(false);
  });

  it('accepts allowUnattended alone, only as a boolean, and never beside askEachTime true (#198)', () => {
    const parses = (body: unknown) => UpdateSecretRoutingRequest.safeParse(body).success;
    expect(parses({ allowUnattended: true })).toBe(true);
    expect(parses({ allowUnattended: false })).toBe(true);
    expect(parses({ allowUnattended: 'true' })).toBe(false);
    expect(parses({ allowUnattended: null })).toBe(false);
    expect(parses({ allowUnattended: true, extra: 1 })).toBe(false);
    expect(parses({ allowUnattended: true, askEachTime: true })).toBe(false);
    expect(parses({ allowUnattended: true, askEachTime: false })).toBe(true);
    expect(parses({ allowUnattended: false, askEachTime: true })).toBe(true);
  });
});

const KEY = { name: 'X-Api-Key', secret: true };
const APP_ID = { name: 'X-App-Id', secret: false };
const SHORTEST_SECRET = 's'.repeat(SECRET_MIN_SECRET_VALUE_LENGTH);

const headersBody = (patch: Record<string, unknown> = {}) => ({
  name: 'komodo',
  host: 'komodo.example.com',
  scheme: 'headers',
  injections: [KEY, APP_ID],
  values: [SHORTEST_SECRET, 'a'],
  ...patch,
});

const numbered = (count: number) => ({
  injections: Array.from({ length: count }, (_, i) => ({ name: `X-Key-${i}`, secret: true })),
  values: Array.from({ length: count }, () => SHORTEST_SECRET),
});

describe('CreateSecretRequest headers scheme', () => {
  it('accepts 2 to 4 headers, a short public value, and defaults in to header', () => {
    expect(CreateSecretRequest.parse(headersBody()).injections).toEqual([
      { in: 'header', ...KEY },
      { in: 'header', ...APP_ID },
    ]);
    expect(CreateSecretRequest.safeParse(headersBody(numbered(4))).success).toBe(true);
    const longest = { name: 'a'.repeat(128), secret: false, in: 'header' };
    expect(CreateSecretRequest.safeParse(headersBody({ injections: [KEY, longest] })).success).toBe(
      true,
    );
  });

  const second = (patch: Record<string, unknown>) => ({
    injections: [KEY, { ...APP_ID, ...patch }],
  });

  it.each([
    ['no injections', { injections: undefined }],
    ['one injection', numbered(1)],
    ['five injections', numbered(5)],
    ['in query', second({ in: 'query' })],
    ['a name with a space', second({ name: 'X Key' })],
    ['an empty name', second({ name: '' })],
    ['a name over 128 characters', second({ name: 'a'.repeat(129) })],
    ['a blocked name', second({ name: 'Cookie' })],
    ['a blocked prefix', second({ name: 'Proxy-Authorization' })],
    ['names equal but for case', second({ name: 'x-api-KEY' })],
    ['no secret flag', second({ secret: undefined })],
    ['a value inside an injection', second({ value: SHORTEST_SECRET })],
    ['no secret:true entry', { injections: [{ ...KEY, secret: false }, APP_ID] }],
    ['no values', { values: undefined }],
    ['fewer values than injections', { values: [SHORTEST_SECRET] }],
    ['more values than injections', { values: [SHORTEST_SECRET, 'a', 'b'] }],
    ['a short secret value', { values: [SHORTEST_SECRET.slice(1), 'a'] }],
    ['an empty public value', { values: [SHORTEST_SECRET, ''] }],
    ['a control character', { values: [SHORTEST_SECRET, 'a\n'] }],
    ['an over-long value', { values: [SHORTEST_SECRET, 'x'.repeat(8193)] }],
    ['a single value', { value: SHORTEST_SECRET }],
    ['a header', { header: 'X-Api-Key' }],
    ['a username', { username: 'ci' }],
  ])('refuses %s', (_label, patch) => {
    expect(CreateSecretRequest.safeParse(headersBody(patch)).success).toBe(false);
  });

  it.each([
    ['injections', { injections: [KEY, APP_ID] }],
    ['values', { values: [SHORTEST_SECRET, SHORTEST_SECRET] }],
  ])('refuses %s on another scheme', (_label, patch) => {
    const body = create('api.github.com');
    expect(CreateSecretRequest.safeParse({ ...body, ...patch }).success).toBe(false);
  });

  it('still requires a value on another scheme', () => {
    const body = { ...create('api.github.com'), value: undefined };
    expect(CreateSecretRequest.safeParse(body).success).toBe(false);
  });
});

describe('SetSecretValueRequest values', () => {
  it('takes 2 to 4 values; their secret flags are checked by the server', () => {
    for (const values of [['a', 'b'], numbered(4).values]) {
      expect(SetSecretValueRequest.safeParse({ values }).success).toBe(true);
    }
  });

  it.each([
    ['neither value nor values', {}],
    ['both value and values', { value: 'a', values: ['a', 'b'] }],
    ['one value in the list', { values: ['a'] }],
    ['five values', { values: numbered(5).values }],
    ['an empty entry', { values: ['a', ''] }],
    ['a control character', { values: ['a', 'b\u0000'] }],
    ['an over-long entry', { values: ['a', 'x'.repeat(8193)] }],
  ])('refuses %s', (_label, body) => {
    expect(SetSecretValueRequest.safeParse(body).success).toBe(false);
  });
});

describe('secret values in validation errors', () => {
  const SENTINEL = 'zq9';
  const errorText = (result: { success: boolean; error?: Error }): string => {
    expect(result.success).toBe(false);
    return result.error?.message ?? '';
  };

  it.each([
    ['a short secret value', headersBody({ values: [SENTINEL, 'a'] })],
    ['a control character', headersBody({ values: [`${SENTINEL}\n`, 'a'] })],
    ['a value on the wrong scheme', { ...create('api.github.com'), values: [SENTINEL, SENTINEL] }],
    ['a value inside an injection', headersBody({ injections: [KEY, { ...APP_ID, v: SENTINEL }] })],
    ['a value as in', headersBody({ injections: [KEY, { ...APP_ID, in: SENTINEL }] })],
  ])('are never echoed for %s', (_label, body) => {
    expect(errorText(CreateSecretRequest.safeParse(body))).not.toContain(SENTINEL);
  });

  it('are never echoed when setting values', () => {
    const body = { value: SENTINEL, values: [SENTINEL, `${SENTINEL}\n`] };
    expect(errorText(SetSecretValueRequest.safeParse(body))).not.toContain(SENTINEL);
  });
});
