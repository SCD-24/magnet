import { Code, ConnectError } from '@connectrpc/connect';
import type { Client } from '@connectrpc/connect';
import type { UserDirectory } from '@magnet/guard-proto';
import { createLogger, startHttpServer } from '@magnet/service-kit';
import type { HttpServer } from '@magnet/service-kit';
import type pg from 'pg';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { setAccountCapResolver } from './account-cap.js';
import { createRoutes } from './routes.js';
import type { Verifier } from './routes.js';
import { stubAgents } from './test-helpers.js';

const T1 = '01HZ0000000000000000000001';
const T2 = '01HZ0000000000000000000002';
const listPendingAccounts = vi.fn();
const decideAccount = vi.fn();
const listAccountDecisions = vi.fn();
let adminId = 'admin-id';
let firstAdmin = false;
const originalEnv = process.env.MAGNET_ADMIN_EMAILS;
const directory = {
  ensureUser: () =>
    Promise.resolve({
      userId: adminId,
      username: 'a',
      defaultAgentId: '',
      status: 'approved',
      firstAdmin,
    }),
  listPendingAccounts,
  decideAccount,
  listAccountDecisions,
} as unknown as Client<typeof UserDirectory>;

const verifierFor = (email: string, emailVerified: boolean): Verifier => ({
  verify: () =>
    Promise.resolve({ issuer: 'i', subject: 's', preferredUsername: 'p', email, emailVerified }),
});

const servers: HttpServer[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) await s.close();
  vi.clearAllMocks();
  setAccountCapResolver(undefined);
  adminId = 'admin-id';
  firstAdmin = false;
  if (originalEnv === undefined) delete process.env.MAGNET_ADMIN_EMAILS;
  else process.env.MAGNET_ADMIN_EMAILS = originalEnv;
});

async function start(raw: string | undefined, email = 'Boss@Example.com', verified = true) {
  if (raw === undefined) delete process.env.MAGNET_ADMIN_EMAILS;
  else process.env.MAGNET_ADMIN_EMAILS = raw;
  const s = await startHttpServer({
    service: 'platform-api',
    port: 0,
    host: '127.0.0.1',
    logger: createLogger('test', 'silent'),
    handler: createRoutes({
      verifier: verifierFor(email, verified),
      userDirectory: directory,
      agents: stubAgents(() => ({})),
      pool: {} as pg.Pool,
      webOrigin: 'https://app.example',
    }),
  });
  servers.push(s);
  return (path: string, method = 'GET'): Promise<Response> =>
    fetch(`http://127.0.0.1:${s.port}${path}`, {
      method,
      headers: { authorization: 'Bearer t' },
    });
}

describe('admin routes', () => {
  it.each([
    ['non-admin address', 'boss@example.com', 'other@example.com', true],
    ['unverified admin address', 'boss@example.com', 'boss@example.com', false],
    ['empty env', '', 'boss@example.com', true],
    ['unset env', undefined, 'boss@example.com', true],
  ])('403 for %s', async (_n, env, email, verified) => {
    const call = await start(env, email, verified);
    for (const [p, m] of [
      ['/v1/admin/users', 'GET'],
      ['/v1/admin/decisions', 'GET'],
      ['/v1/admin/feedback', 'GET'],
      ['/v1/admin/users/x/approve', 'POST'],
      ['/v1/admin/users/x/reject', 'POST'],
    ] as const) {
      const res = await call(p, m);
      expect(res.status).toBe(403);
      const body = (await res.json()) as { error: string; code: string };
      expect(body.error).toBe('forbidden');
      expect(body.code).toBe('forbidden');
    }
    expect(listPendingAccounts).not.toHaveBeenCalled();
    expect(decideAccount).not.toHaveBeenCalled();
  });

  it('lets the local-mode first admin (registry says so) in without an admin email; others stay 403', async () => {
    listPendingAccounts.mockResolvedValue({ accounts: [] });
    firstAdmin = true;
    const call = await start(undefined, 'nobody@example.com', false);
    expect((await call('/v1/admin/users?status=pending')).status).toBe(200);
    firstAdmin = false;
    expect((await call('/v1/admin/users?status=pending')).status).toBe(403);
  });

  it('lists pending accounts case-insensitively, exposing only safe fields', async () => {
    listPendingAccounts.mockResolvedValue({
      accounts: [
        {
          userId: 'u9',
          username: 'nn',
          email: 'n@x.io',
          emailVerified: false,
          name: 'Secret',
          signedUpAt: 't',
          status: 'pending',
        },
      ],
    });
    const call = await start(' other@x.io, BOSS@example.com ');
    const res = await call('/v1/admin/users?status=pending');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      users: [
        {
          id: 'u9',
          username: 'nn',
          email: 'n@x.io',
          emailVerified: false,
          signedUpAt: 't',
          status: 'pending',
        },
      ],
    });
    expect(listPendingAccounts).toHaveBeenLastCalledWith(
      expect.objectContaining({ status: 'pending' }),
    );
    const bad = await call('/v1/admin/users?status=approved');
    expect(bad.status).toBe(400);
    expect(((await bad.json()) as { code: string }).code).toBe('invalid_status');
  });

  it('lists rejected accounts for status=rejected and pending by default', async () => {
    listPendingAccounts.mockResolvedValue({ accounts: [] });
    const call = await start('boss@example.com');
    expect((await call('/v1/admin/users?status=rejected')).status).toBe(200);
    expect(listPendingAccounts).toHaveBeenLastCalledWith(
      expect.objectContaining({ status: 'rejected' }),
    );
    await call('/v1/admin/users');
    expect(listPendingAccounts).toHaveBeenLastCalledWith(
      expect.objectContaining({ status: 'pending' }),
    );
  });

  it('an admin cannot decide their own account: 400 before the registry', async () => {
    adminId = T1;
    const call = await start('boss@example.com');
    const res = await call(`/v1/admin/users/${T1}/approve`, 'POST');
    expect(res.status).toBe(400);
    expect(((await res.json()) as { code: string }).code).toBe('cannot_decide_self');
    expect(decideAccount).not.toHaveBeenCalled();
    decideAccount.mockRejectedValueOnce(new ConnectError('x', Code.InvalidArgument));
    const viaRegistry = await call(`/v1/admin/users/${T2}/reject`, 'POST');
    expect(viaRegistry.status).toBe(400);
    expect(((await viaRegistry.json()) as { code: string }).code).toBe('cannot_decide_self');
  });

  it('approves and rejects with the caller as actor and the current cap; unknown target is 404', async () => {
    setAccountCapResolver(() => Promise.resolve(3));
    decideAccount.mockResolvedValue({});
    const call = await start('boss@example.com');
    expect((await call(`/v1/admin/users/${T1}/approve`, 'POST')).status).toBe(200);
    expect(decideAccount).toHaveBeenLastCalledWith({
      actorUserId: 'admin-id',
      targetUserId: T1,
      approve: true,
      actorEmail: 'Boss@Example.com',
      actorEmailVerified: true,
      cap: 3,
    });
    expect((await call(`/v1/admin/users/${T2}/reject`, 'POST')).status).toBe(200);
    expect(decideAccount).toHaveBeenLastCalledWith({
      actorUserId: 'admin-id',
      targetUserId: T2,
      approve: false,
      actorEmail: 'Boss@Example.com',
      actorEmailVerified: true,
      cap: 3,
    });
    decideAccount.mockRejectedValueOnce(new ConnectError('nf', Code.NotFound));
    expect((await call(`/v1/admin/users/${T1}/approve`, 'POST')).status).toBe(404);
  });

  it('rejects a malformed id with 400 invalid_id before calling the registry', async () => {
    const call = await start('boss@example.com');
    const res = await call('/v1/admin/users/t1/approve', 'POST');
    expect(res.status).toBe(400);
    expect(((await res.json()) as { code: string }).code).toBe('invalid_id');
    expect(decideAccount).not.toHaveBeenCalled();
  });

  it('answers 409 account_cap_reached with the cap that was sent', async () => {
    // First answer: the request's own sign-in; second: the decision.
    const cap = vi.fn().mockResolvedValueOnce(1).mockResolvedValueOnce(3).mockResolvedValue(9);
    const call = await start('boss@example.com');
    setAccountCapResolver(cap);
    decideAccount.mockRejectedValueOnce(
      new ConnectError('account_cap_reached', Code.ResourceExhausted),
    );
    const res = await call(`/v1/admin/users/${T1}/approve`, 'POST');
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      error: 'account_cap_reached',
      code: 'account_cap_reached',
      message: 'account cap reached',
      max_accounts: 3,
    });
    expect(decideAccount).toHaveBeenLastCalledWith(expect.objectContaining({ cap: 3 }));
    expect(cap).toHaveBeenCalledTimes(2);
  });

  it('does not report a transport ResourceExhausted as the account cap', async () => {
    const call = await start('boss@example.com');
    decideAccount.mockRejectedValueOnce(
      new ConnectError('http/2 stream closed', Code.ResourceExhausted),
    );
    const res = await call(`/v1/admin/users/${T1}/approve`, 'POST');
    expect(res.status).toBe(500);
    expect(await res.text()).not.toContain('account_cap_reached');
  });

  it('maps registry FailedPrecondition to 409 and PermissionDenied to 403', async () => {
    const call = await start('boss@example.com');
    decideAccount.mockRejectedValueOnce(new ConnectError('x', Code.FailedPrecondition));
    const conflict = await call(`/v1/admin/users/${T1}/approve`, 'POST');
    expect(conflict.status).toBe(409);
    expect(((await conflict.json()) as { code: string }).code).toBe('invalid_transition');
    decideAccount.mockRejectedValueOnce(new ConnectError('x', Code.PermissionDenied));
    const denied = await call(`/v1/admin/users/${T1}/reject`, 'POST');
    expect(denied.status).toBe(403);
    expect(((await denied.json()) as { code: string }).code).toBe('forbidden');
    listPendingAccounts.mockRejectedValueOnce(new ConnectError('x', Code.PermissionDenied));
    expect((await call('/v1/admin/users')).status).toBe(403);
    expect(listPendingAccounts).toHaveBeenLastCalledWith({
      actorUserId: 'admin-id',
      actorEmail: 'Boss@Example.com',
      actorEmailVerified: true,
      status: 'pending',
    });
  });

  it('removing the email from env removes admin on the next request, no restart', async () => {
    const call = await start('boss@example.com');
    const isAdmin = async (): Promise<boolean> =>
      ((await (await call('/v1/me')).json()) as { isAdmin: boolean }).isAdmin;
    expect(await isAdmin()).toBe(true);
    process.env.MAGNET_ADMIN_EMAILS = 'other@example.com';
    expect(await isAdmin()).toBe(false);
    expect((await call('/v1/admin/users')).status).toBe(403);
    process.env.MAGNET_ADMIN_EMAILS = 'BOSS@example.com';
    expect(await isAdmin()).toBe(true);
  });

  it('reports isAdmin on /v1/me', async () => {
    const call = await start('boss@example.com');
    expect(((await (await call('/v1/me')).json()) as { isAdmin: boolean }).isAdmin).toBe(true);
  });
});

describe('GET /v1/admin/decisions', () => {
  const CURSOR = '01HZ0000000000000000000009';
  it('returns decisions and the next cursor, asking the registry for 50', async () => {
    listAccountDecisions.mockResolvedValue({
      decisions: [
        {
          id: T2,
          decidedAt: '2025-05-14T15:42:00.000Z',
          decision: 'approved',
          adminUsername: 'alex',
          adminDeleted: false,
          personUsername: 'Deleted user',
          personDeleted: true,
        },
      ],
      nextCursor: T2,
    });
    const call = await start('boss@example.com');
    const res = await call(`/v1/admin/decisions?cursor=${CURSOR}`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      decisions: [
        {
          id: T2,
          decidedAt: '2025-05-14T15:42:00.000Z',
          decision: 'approved',
          admin: { username: 'alex', deleted: false },
          person: { username: 'Deleted user', deleted: true },
        },
      ],
      nextCursor: T2,
    });
    expect(listAccountDecisions).toHaveBeenCalledWith({
      actorUserId: 'admin-id',
      actorEmail: 'Boss@Example.com',
      actorEmailVerified: true,
      limit: 50,
      cursor: CURSOR,
    });
  });

  it('nextCursor is null on the last page and the first page has no cursor', async () => {
    listAccountDecisions.mockResolvedValue({ decisions: [], nextCursor: '' });
    const call = await start('boss@example.com');
    const res = await call('/v1/admin/decisions');
    expect(await res.json()).toEqual({ decisions: [], nextCursor: null });
    expect(listAccountDecisions.mock.calls[0]?.[0]).toMatchObject({ cursor: '' });
  });

  it('400 for a bad cursor without calling the registry', async () => {
    const call = await start('boss@example.com');
    const res = await call('/v1/admin/decisions?cursor=nope');
    expect(res.status).toBe(400);
    expect(((await res.json()) as { code: string }).code).toBe('invalid_cursor');
    expect(listAccountDecisions).not.toHaveBeenCalled();
  });

  it('403 when the registry refuses, 405-free for other methods (POST is not a route)', async () => {
    listAccountDecisions.mockRejectedValue(new ConnectError('admin only', Code.PermissionDenied));
    const call = await start('boss@example.com');
    expect((await call('/v1/admin/decisions')).status).toBe(403);
    expect((await call('/v1/admin/decisions', 'POST')).status).not.toBe(200);
  });
});
