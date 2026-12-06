/**
 * The erasure-route allow-list of the Platform API gate (Refs #1430, E2 slice 2, part 2), without
 * a server: exact method and exact path for `erasure_pending`, and no exception for any other
 * status. A prefix or case variant must fail here even though the route table would 404 it.
 */
import type { IncomingMessage } from 'node:http';
import type { Client } from '@connectrpc/connect';
import type { UserDirectory } from '@magnet/guard-proto';
import { describe, expect, it } from 'vitest';
import { isErasureGateRoute } from './account-erasure.js';
import { AccountGateError } from './account-gate.js';
import { authenticate } from './route-auth.js';
import { stubVerifier } from './test-helpers.js';

const USER = '01J0000000000000000000000A';

const caller = (status: string): Parameters<typeof authenticate>[0] => ({
  verifier: stubVerifier,
  userDirectory: {
    ensureUser: () =>
      Promise.resolve({ userId: USER, username: 'n', defaultAgentId: '', created: false, status }),
  } as unknown as Client<typeof UserDirectory>,
});
const request = (method: string): IncomingMessage =>
  ({ method, headers: { authorization: 'Bearer good-a' } }) as IncomingMessage;

describe('isErasureGateRoute', () => {
  it.each([
    ['GET', '/v1/account/erasure', true],
    ['DELETE', '/v1/account/erasure', true],
    ['POST', '/v1/account/erasure', false],
    ['PUT', '/v1/account/erasure', false],
    ['PATCH', '/v1/account/erasure', false],
    [undefined, '/v1/account/erasure', false],
    ['get', '/v1/account/erasure', false],
    ['GET', '/v1/account/erasure/', false],
    ['GET', '/v1/account/erasure/x', false],
    ['DELETE', '/v1/account/erasure/x', false],
    ['GET', '/v1/account/erasure2', false],
    ['GET', '/v1/account', false],
    ['GET', '/v1/account/Erasure', false],
    ['GET', '/v1/me', false],
    ['GET', '', false],
  ])('%s %s -> %s', (method, path, allowed) => {
    expect(isErasureGateRoute(method, path)).toBe(allowed);
  });
});

describe('authenticate with an erasure_pending account', () => {
  it('admits GET and DELETE of the erasure route only', async () => {
    for (const method of ['GET', 'DELETE']) {
      const out = await authenticate(
        caller('erasure_pending'),
        request(method),
        '/v1/account/erasure',
      );
      expect(out.userId).toBe(USER);
    }
  });

  it.each([
    ['POST', '/v1/account/erasure'],
    ['GET', '/v1/account/erasure/x'],
    ['GET', '/v1/me'],
    ['GET', undefined],
  ])('refuses %s %s with account_erasure_pending', async (method, path) => {
    const err = await authenticate(caller('erasure_pending'), request(method), path).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(AccountGateError);
    expect((err as AccountGateError).code).toBe('account_erasure_pending');
  });

  it.each(['suspended', 'rejected', 'pending', 'something_new', ''])(
    'a %s account gets no exception on the erasure route',
    async (status) => {
      const err = await authenticate(caller(status), request('GET'), '/v1/account/erasure').catch(
        (e: unknown) => e,
      );
      expect(err).toBeInstanceOf(AccountGateError);
      expect((err as AccountGateError).code).not.toBe('account_erasure_pending');
    },
  );
});
