import { Code, ConnectError } from '@connectrpc/connect';
import { describe, expect, it } from 'vitest';
import {
  HTTP_UNAVAILABLE,
  CREATE,
  FAKE_VALUE,
  USER,
  call,
  db,
  deleteSecret,
  logLines,
  putHostRoutes,
  putSecret,
  seed,
  useSecretsHarness,
} from './secrets-harness.js';
import { PUT_HOST_ROUTES_TIMEOUT_MS, SECRET_WRITE_TIMEOUT_MS } from './secrets-gateway.js';
import { CLEANUP_TIMEOUT_MS } from './secrets-value.js';

const HTTP_NO_CONTENT = 204;

useSecretsHarness();

describe('PATCH /v1/secrets/:id/routing deadline', () => {
  it('puts a deadline on PutHostRoutes and answers 503 secrets_timeout, rolled back, when it is missed', async () => {
    putHostRoutes.mockRejectedValue(new ConnectError('slow secret detail', Code.DeadlineExceeded));
    const mine = seed(USER, { host: 'api.github.com', status: 'set', path_prefixes: ['/a'] });
    const res = await call('PATCH', `/v1/secrets/${mine.id}/routing`, { pathPrefixes: ['/b'] });
    expect(res.status).toBe(HTTP_UNAVAILABLE);
    const text = JSON.stringify(await res.json());
    expect(text).toContain('secrets_timeout');
    expect(text).not.toContain('slow secret detail');
    expect(db.rows[0]?.path_prefixes).toEqual(['/a']);
    expect(putHostRoutes.mock.calls[0]?.[1]).toEqual({ timeoutMs: PUT_HOST_ROUTES_TIMEOUT_MS });
  });
});

describe('secret writes: PutSecret and DeleteSecret deadline', () => {
  const missed = () => new ConnectError(`slow ${FAKE_VALUE}`, Code.DeadlineExceeded);

  async function expectTimeout(res: Response): Promise<void> {
    expect(res.status).toBe(HTTP_UNAVAILABLE);
    const text = await res.text();
    expect(JSON.parse(text)).toMatchObject({ code: 'secrets_timeout' });
    expect(text).not.toContain(FAKE_VALUE);
    expect(logLines.join('\n')).not.toContain(FAKE_VALUE);
  }

  it('gives POST /v1/secrets the deadline and leaves no row when it is missed', async () => {
    putSecret.mockRejectedValue(missed());
    await expectTimeout(await call('POST', '/v1/secrets', CREATE));
    expect(putSecret.mock.calls[0]?.[1]).toEqual({ timeoutMs: SECRET_WRITE_TIMEOUT_MS });
    expect(db.rows).toEqual([]);
  });

  it('gives PUT /v1/secrets/:id/value the deadline and leaves the row pending', async () => {
    const pending = seed(USER);
    putSecret.mockRejectedValue(missed());
    await expectTimeout(
      await call('PUT', `/v1/secrets/${pending.id}/value`, { value: FAKE_VALUE }),
    );
    expect(putSecret.mock.calls[0]?.[1]).toEqual({ timeoutMs: SECRET_WRITE_TIMEOUT_MS });
    expect(db.rows[0]).toMatchObject({ status: 'pending', set_at: null });
  });

  it('gives DELETE /v1/secrets/:id the deadline and keeps the secret set when it is missed', async () => {
    const set = seed(USER, { status: 'set' });
    deleteSecret.mockRejectedValueOnce(missed());
    await expectTimeout(await call('DELETE', `/v1/secrets/${set.id}`));
    expect(deleteSecret.mock.calls[0]?.[1]).toEqual({ timeoutMs: SECRET_WRITE_TIMEOUT_MS });
    expect(db.rows[0]).toMatchObject({ status: 'set' });
    // The retry is not blocked by the failed attempt: the row was rolled back, not left locked.
    expect((await call('DELETE', `/v1/secrets/${set.id}`)).status).toBe(HTTP_NO_CONTENT);
    expect(db.rows[0]).toMatchObject({ status: 'revoked' });
  });
});

describe('secret writes: cleanup after a PutSecret that timed out (#121)', () => {
  const missed = () => new ConnectError(`slow `, Code.DeadlineExceeded);

  it('deletes what a timed-out create may have written, with a newer generation, and answers 503 secrets_timeout', async () => {
    putSecret.mockRejectedValue(missed());
    const res = await call('POST', '/v1/secrets', CREATE);
    expect(res.status).toBe(HTTP_UNAVAILABLE);
    expect(await res.json()).toMatchObject({ code: 'secrets_timeout' });
    expect(db.rows).toEqual([]);
    expect(deleteSecret).toHaveBeenCalledTimes(1);
    const [req, opts] = deleteSecret.mock.calls[0] ?? [];
    expect(req).toMatchObject({ userId: USER, name: 'github', routes: [] });
    expect(opts).toEqual({ timeoutMs: CLEANUP_TIMEOUT_MS });
    const generationOf = (r: unknown): bigint => (r as { generation: bigint }).generation;
    expect(generationOf(req)).toBeGreaterThan(generationOf(putSecret.mock.calls[0]?.[0]));
  });

  it('leaves the other routes of the host in place when it cleans up', async () => {
    seed(USER, { name: 'other', host: 'api.github.com', status: 'set', path_prefixes: ['/a'] });
    putSecret.mockRejectedValue(missed());
    await call('POST', '/v1/secrets', { ...CREATE, pathPrefixes: ['/b'] });
    const req = deleteSecret.mock.calls[0]?.[0];
    expect(req?.routes).toHaveLength(1);
    expect(req?.routes[0]).toMatchObject({ handle: 'user.other' });
  });

  it('still answers 503 secrets_timeout, logging a warning, when the cleanup fails too', async () => {
    putSecret.mockRejectedValue(missed());
    deleteSecret.mockRejectedValue(new ConnectError(`down `, Code.Unavailable));
    const res = await call('POST', '/v1/secrets', CREATE);
    expect(res.status).toBe(HTTP_UNAVAILABLE);
    expect(await res.json()).toMatchObject({ code: 'secrets_timeout' });
    expect(logLines.join('\n')).toContain('cleanup after a timed-out secret write failed');
    expect(logLines.join('\n')).not.toContain(FAKE_VALUE);
  });

  it('cleans up a value put on a pending secret that timed out, and keeps the row pending', async () => {
    const pending = seed(USER);
    putSecret.mockRejectedValue(missed());
    const res = await call('PUT', `/v1/secrets/${pending.id}/value`, { value: FAKE_VALUE });
    expect(res.status).toBe(HTTP_UNAVAILABLE);
    expect(deleteSecret).toHaveBeenCalledTimes(1);
    expect(deleteSecret.mock.calls[0]?.[0]).toMatchObject({ userId: USER, name: pending.name });
    expect(db.rows[0]).toMatchObject({ status: 'pending', set_at: null });
  });

  it('does not delete the old value when a replacement of a set secret times out', async () => {
    const set = seed(USER, { status: 'set' });
    putSecret.mockRejectedValue(missed());
    const res = await call('PUT', `/v1/secrets/${set.id}/value`, { value: FAKE_VALUE });
    expect(res.status).toBe(HTTP_UNAVAILABLE);
    expect(deleteSecret).not.toHaveBeenCalled();
  });

  it.each([
    ['unavailable', Code.Unavailable],
    ['upstream', Code.Internal],
    ['timeout', Code.DeadlineExceeded],
  ])(
    'cleans up a create whose write failed with %s: the call may have been applied (one Vault call past its own 5 s limit inside the 8 s budget)',
    async (_label, code) => {
      putSecret.mockRejectedValue(new ConnectError('x', code));
      await call('POST', '/v1/secrets', CREATE);
      expect(db.rows).toEqual([]);
      expect(deleteSecret).toHaveBeenCalledTimes(1);
      expect(deleteSecret.mock.calls[0]?.[0]).toMatchObject({
        userId: USER,
        name: 'github',
        routes: [],
      });
    },
  );

  it('cleans up a value put on a pending secret after Unavailable, and keeps the row pending', async () => {
    const pending = seed(USER);
    putSecret.mockRejectedValue(new ConnectError('x', Code.Unavailable));
    const res = await call('PUT', `/v1/secrets/${pending.id}/value`, { value: FAKE_VALUE });
    expect(await res.json()).toMatchObject({ code: 'secrets_unavailable' });
    expect(deleteSecret).toHaveBeenCalledTimes(1);
    expect(db.rows[0]).toMatchObject({ status: 'pending', set_at: null });
  });

  it('does not delete the old value when a replacement of a set secret fails with Unavailable', async () => {
    const set = seed(USER, { status: 'set' });
    putSecret.mockRejectedValue(new ConnectError('x', Code.Unavailable));
    await call('PUT', `/v1/secrets/${set.id}/value`, { value: FAKE_VALUE });
    expect(deleteSecret).not.toHaveBeenCalled();
  });

  it.each([
    ['invalid', Code.InvalidArgument],
    ['conflict', Code.AlreadyExists],
    ['stale (Aborted)', Code.Aborted],
  ])(
    'does not clean up after a %s failure of the create: Vault refused the write',
    async (_label, code) => {
      putSecret.mockRejectedValue(new ConnectError('x', code));
      await call('POST', '/v1/secrets', CREATE);
      expect(deleteSecret).not.toHaveBeenCalled();
    },
  );
});
