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
