/** Scheme `headers`: several values per secret, and reading the non-secret ones back. */
import { randomUUID } from 'node:crypto';
import { Code, ConnectError } from '@connectrpc/connect';
import { SECRET_MAX_VALUE_LENGTH, SecretSummary } from '@magnet/api-contract/secrets';
import { describe, expect, it } from 'vitest';

import {
  AGENT_A,
  CREATE,
  FAKE_VALUE,
  ROUTE_OPEN,
  OTHER,
  USER,
  call,
  db,
  getPublicValues,
  putSecret,
  seed,
  start,
  logLines,
  useSecretsHarness,
  HTTP_OK,
  HTTP_CREATED,
  HTTP_BAD_REQUEST,
  HTTP_NOT_FOUND,
  HTTP_CONFLICT,
  HTTP_BAD_GATEWAY,
  HTTP_UNAVAILABLE,
} from './secrets-harness.js';
import { SECRET_WRITE_TIMEOUT_MS } from './secrets-gateway.js';

useSecretsHarness();

const APP_ID = 'app-1234';
const INJECTIONS = [
  { in: 'header' as const, name: 'x-app-id', secret: false },
  { in: 'header' as const, name: 'x-api-key', secret: true },
];
const HEADERS = {
  ...{ name: 'two', host: 'two.example.com', scheme: 'headers' as const },
  injections: INJECTIONS,
  values: [APP_ID, FAKE_VALUE],
};
const SENT = [
  { location: 'header', name: 'x-app-id', value: APP_ID, secret: false },
  { location: 'header', name: 'x-api-key', value: FAKE_VALUE, secret: true },
];
const PUT_HEADERS = {
  ...{ userId: USER, name: 'two', host: 'two.example.com', scheme: 'headers' },
  ...{ header: '', username: '', value: '', injections: SENT },
  routes: [{ ...ROUTE_OPEN, handle: 'user.two' }],
  generation: expect.any(BigInt),
};
const stored = (over: Parameters<typeof seed>[1] = {}) =>
  seed(USER, {
    ...{ name: 'two', host: 'two.example.com', scheme: 'headers' },
    injections: INJECTIONS,
    ...over,
  });
const publicPath = (id: string) => `/v1/secrets/${id}/public-values`;

describe('POST /v1/secrets with scheme headers', () => {
  it('stores the injections, sends both values in order and returns no value', async () => {
    const res = await call('POST', '/v1/secrets', HEADERS);
    expect(res.status).toBe(HTTP_CREATED);
    const text = await res.text();
    expect(SecretSummary.parse(JSON.parse(text)).injections).toEqual(INJECTIONS);
    for (const value of HEADERS.values) {
      expect(text).not.toContain(value);
      expect(JSON.stringify(db.rows)).not.toContain(value);
      expect(logLines.join('\n')).not.toContain(value);
    }
    expect(putSecret).toHaveBeenCalledWith(PUT_HEADERS, { timeoutMs: SECRET_WRITE_TIMEOUT_MS });
    expect(db.rows[0]).toMatchObject({ status: 'set', injections: INJECTIONS });
    const list = await (await call('GET', '/v1/secrets')).json();
    expect(list).toEqual([expect.objectContaining({ injections: INJECTIONS })]);
  });

  it.each([
    ['too many values', { ...HEADERS, values: [APP_ID, FAKE_VALUE, FAKE_VALUE] }],
    ['too few values', { ...HEADERS, values: [FAKE_VALUE] }],
    ['value instead of values', { ...HEADERS, values: undefined, value: FAKE_VALUE }],
    ['values with bearer', { ...CREATE, values: HEADERS.values }],
  ])('answers 400 for %s without echoing a value', async (_, body) => {
    const res = await call('POST', '/v1/secrets', body);
    expect(res.status).toBe(HTTP_BAD_REQUEST);
    expect(await res.text()).not.toContain(FAKE_VALUE);
    expect(putSecret).not.toHaveBeenCalled();
    expect(db.rows).toEqual([]);
  });
});

describe('PUT /v1/secrets/:id/value with scheme headers', () => {
  it('accepts four values of the longest length in multi-byte characters', async () => {
    const injections = ['x-a', 'x-b', 'x-c', 'x-d'].map((name) => ({ ...INJECTIONS[1]!, name }));
    const row = stored({ injections });
    const values = injections.map(() => '\u20ac'.repeat(SECRET_MAX_VALUE_LENGTH));
    const res = await call('PUT', `/v1/secrets/${row.id}/value`, { values });
    expect(res.status).toBe(HTTP_OK);
  });

  it.each([
    ['a pending request of an agent', { requested_by_agent: AGENT_A }],
    ['a set secret', { status: 'set' as const, set_at: new Date(0) }],
  ])('zips the stored injections with the values for %s', async (_, over) => {
    const row = stored(over);
    const res = await call('PUT', `/v1/secrets/${row.id}/value`, { values: HEADERS.values });
    expect(res.status).toBe(HTTP_OK);
    const text = await res.text();
    expect(SecretSummary.parse(JSON.parse(text))).toMatchObject({
      status: 'set',
      injections: INJECTIONS,
    });
    expect(text).not.toContain(FAKE_VALUE);
    expect(putSecret).toHaveBeenCalledWith(PUT_HEADERS, { timeoutMs: SECRET_WRITE_TIMEOUT_MS });
  });

  it.each([
    ['too many values', 'headers', { values: [APP_ID, FAKE_VALUE, FAKE_VALUE] }, 'values'],
    ['value for headers', 'headers', { value: FAKE_VALUE }, 'value'],
    ['values for bearer', 'bearer', { values: HEADERS.values }, 'values'],
  ] as const)('answers 400 for %s and leaves the row pending', async (_, scheme, body, field) => {
    const row = stored({ scheme, injections: scheme === 'headers' ? INJECTIONS : [] });
    const res = await call('PUT', `/v1/secrets/${row.id}/value`, body);
    expect(res.status).toBe(HTTP_BAD_REQUEST);
    const text = await res.text();
    expect(JSON.parse(text)).toMatchObject({ code: 'invalid_body' });
    expect(text).toContain(`invalid fields: ${field}`);
    expect(text).not.toContain(FAKE_VALUE);
    expect(putSecret).not.toHaveBeenCalled();
    expect(db.rows[0]).toMatchObject({ status: 'pending', set_at: null });
  });

  it('answers 400 for fewer values than the three stored headers', async () => {
    const third = { in: 'header' as const, name: 'x-third', secret: false };
    const row = stored({ injections: [...INJECTIONS, third] });
    const res = await call('PUT', `/v1/secrets/${row.id}/value`, { values: HEADERS.values });
    expect(res.status).toBe(HTTP_BAD_REQUEST);
    expect(putSecret).not.toHaveBeenCalled();
  });
});

describe('GET /v1/secrets/:id/public-values', () => {
  it('returns only the names and values the gateway returns, and logs none', async () => {
    const row = stored({ status: 'set' });
    getPublicValues.mockResolvedValue({
      values: [{ $typeName: 'platform.v1.PublicValue', name: 'x-app-id', value: APP_ID }],
    });
    const res = await call('GET', publicPath(row.id));
    expect(res.status).toBe(HTTP_OK);
    expect(await res.json()).toEqual({ values: [{ name: 'x-app-id', value: APP_ID }] });
    expect(getPublicValues).toHaveBeenCalledWith({ userId: USER, name: 'two' });
    expect(logLines.join('\n')).not.toContain(APP_ID);
  });

  it("answers 404 for another user's, an unknown and a malformed id without a gateway call", async () => {
    const theirs = seed(OTHER, { scheme: 'headers', status: 'set', injections: INJECTIONS });
    for (const id of [theirs.id, randomUUID(), 'nope']) {
      const res = await call('GET', publicPath(id));
      expect(res.status).toBe(HTTP_NOT_FOUND);
      expect(await res.json()).toMatchObject({ code: 'unknown_secret' });
    }
    expect(getPublicValues).not.toHaveBeenCalled();
  });

  it.each([
    ['a pending headers secret', { status: 'pending' as const }],
    ['a set secret of another scheme', { status: 'set' as const, scheme: 'bearer' as const }],
    [
      'a revoked secret of another scheme',
      { status: 'revoked' as const, scheme: 'basic' as const },
    ],
  ])('answers an empty list for %s without a gateway call', async (_, over) => {
    const res = await call('GET', publicPath(stored(over).id));
    expect(res.status).toBe(HTTP_OK);
    expect(await res.json()).toEqual({ values: [] });
    expect(getPublicValues).not.toHaveBeenCalled();
  });

  it('answers 409 secret_revoked for a revoked headers secret', async () => {
    const res = await call('GET', publicPath(stored({ status: 'revoked' }).id));
    expect(res.status).toBe(HTTP_CONFLICT);
    expect(await res.json()).toMatchObject({ code: 'secret_revoked' });
    expect(getPublicValues).not.toHaveBeenCalled();
  });

  it.each([
    [Code.NotFound, HTTP_NOT_FOUND, 'unknown_secret'],
    [Code.Unavailable, HTTP_UNAVAILABLE, 'secrets_unavailable'],
    [Code.Internal, HTTP_BAD_GATEWAY, 'bad_gateway'],
  ])('answers gateway code %s with a fixed %i', async (code, status, name) => {
    const row = stored({ status: 'set' });
    getPublicValues.mockRejectedValue(new ConnectError(`boom ${APP_ID}`, code));
    const res = await call('GET', publicPath(row.id));
    expect(res.status).toBe(status);
    const text = await res.text();
    expect(JSON.parse(text)).toMatchObject({ code: name });
    expect(text).not.toContain(APP_ID);
    expect(logLines.join('\n')).not.toContain(APP_ID);
  });

  it('serves GET only, and answers 503 without a UserSecrets client', async () => {
    const row = stored({ status: 'set' });
    expect((await call('POST', publicPath(row.id), {})).status).toBe(HTTP_NOT_FOUND);
    const bare = await start(undefined);
    const res = await fetch(`http://127.0.0.1:${bare.port}${publicPath(row.id)}`, {
      headers: { authorization: 'Bearer good-a' },
    });
    await bare.close();
    expect(res.status).toBe(HTTP_UNAVAILABLE);
  });
});
