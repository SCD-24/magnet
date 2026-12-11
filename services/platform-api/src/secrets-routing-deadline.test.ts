import { Code, ConnectError } from '@connectrpc/connect';
import { describe, expect, it } from 'vitest';
import {
  HTTP_UNAVAILABLE,
  USER,
  call,
  db,
  putHostRoutes,
  seed,
  useSecretsHarness,
} from './secrets-harness.js';
import { PUT_HOST_ROUTES_TIMEOUT_MS } from './secrets-gateway.js';

useSecretsHarness();

describe('PATCH /v1/secrets/:id/routing deadline', () => {
  it('puts a deadline on PutHostRoutes and answers 503, rolled back, when it is missed', async () => {
    putHostRoutes.mockRejectedValue(new ConnectError('slow secret detail', Code.DeadlineExceeded));
    const mine = seed(USER, { host: 'api.github.com', status: 'set', path_prefixes: ['/a'] });
    const res = await call('PATCH', `/v1/secrets/${mine.id}/routing`, { pathPrefixes: ['/b'] });
    expect(res.status).toBe(HTTP_UNAVAILABLE);
    expect(JSON.stringify(await res.json())).not.toContain('slow secret detail');
    expect(db.rows[0]?.path_prefixes).toEqual(['/a']);
    expect(putHostRoutes.mock.calls[0]?.[1]).toEqual({ timeoutMs: PUT_HOST_ROUTES_TIMEOUT_MS });
  });
});
