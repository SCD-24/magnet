import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Code, ConnectError } from '@connectrpc/connect';
import type { Client } from '@connectrpc/connect';
import { UserDirectory } from '@magnet/guard-proto';
import type { GrpcServer } from '@magnet/service-kit';
import pg from 'pg';
import { startTestClient } from './test-support.js';
import { isAdminActor, parseAdminEmails, registerUsers, sanitizeUsername } from './users.js';

const ULID_A = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const ULID_B = '01ARZ3NDEKTSV4RRFFQ69G5FAW';
const codeOf = async (p: Promise<unknown>): Promise<Code> =>
  ConnectError.from(
    await p.then(
      () => undefined,
      (e: unknown) => e,
    ),
  ).code;

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
let server: GrpcServer;
let client: Client<typeof UserDirectory>;

beforeAll(async () => {
  const started = await startTestClient(UserDirectory, (r) => registerUsers(r, pool));
  server = started.server;
  client = started.client;
});

afterAll(async () => {
  await server.close();
  await pool.end();
});

describe('sanitizeUsername', () => {
  it('lowercases and strips invalid characters', () => {
    expect(sanitizeUsername('Jane.Doe_X-1')).toBe('janedoex-1');
  });
  it('falls back when empty', () => {
    expect(sanitizeUsername('!!!')).toBe('user');
  });
});

describe('parseAdminEmails', () => {
  it('trims and lowercases entries', () => {
    expect([...parseAdminEmails(' A@X.com, b@y.com ,,')]).toEqual(['a@x.com', 'b@y.com']);
  });
  it('fails closed when unset or empty', () => {
    expect(parseAdminEmails(undefined).size).toBe(0);
    expect(parseAdminEmails('').size).toBe(0);
  });
});

describe('isAdminActor', () => {
  const original = process.env.MAGNET_ADMIN_EMAILS;
  afterAll(() => {
    if (original === undefined) delete process.env.MAGNET_ADMIN_EMAILS;
    else process.env.MAGNET_ADMIN_EMAILS = original;
  });
  it('requires a verified email in the list, case-insensitively', () => {
    process.env.MAGNET_ADMIN_EMAILS = 'Boss@X.io';
    expect(isAdminActor('boss@x.IO', true)).toBe(true);
    expect(isAdminActor('boss@x.io', false)).toBe(false);
    expect(isAdminActor('other@x.io', true)).toBe(false);
    expect(isAdminActor('', true)).toBe(false);
  });
  it('fails closed when the env is unset', () => {
    delete process.env.MAGNET_ADMIN_EMAILS;
    expect(isAdminActor('boss@x.io', true)).toBe(false);
  });
});

describe('UserDirectory request validation before the DB', () => {
  it('rejects malformed ULIDs with InvalidArgument', async () => {
    const ok = { actorEmail: 'a@x.io', actorEmailVerified: true };
    expect(
      await codeOf(
        client.decideAccount({ actorUserId: 'nope', targetUserId: ULID_B, approve: true, ...ok }),
      ),
    ).toBe(Code.InvalidArgument);
    expect(
      await codeOf(
        client.decideAccount({ actorUserId: ULID_A, targetUserId: 'nope', approve: true, ...ok }),
      ),
    ).toBe(Code.InvalidArgument);
    expect(await codeOf(client.listPendingAccounts({ actorUserId: 'nope', ...ok }))).toBe(
      Code.InvalidArgument,
    );
    expect(await codeOf(client.getAccountStatus({ userId: 'nope' }))).toBe(Code.InvalidArgument);
  });
  it('rejects a non-admin actor with PermissionDenied', async () => {
    delete process.env.MAGNET_ADMIN_EMAILS;
    expect(
      await codeOf(
        client.decideAccount({
          actorUserId: ULID_A,
          targetUserId: ULID_B,
          approve: true,
          actorEmail: 'a@x.io',
          actorEmailVerified: true,
        }),
      ),
    ).toBe(Code.PermissionDenied);
    expect(
      await codeOf(
        client.listPendingAccounts({
          actorUserId: ULID_A,
          actorEmail: 'a@x.io',
          actorEmailVerified: true,
        }),
      ),
    ).toBe(Code.PermissionDenied);
  });
});

describe('UserDirectory with a recording pool', () => {
  it('resolveUser reads status via get_account_status only, never ensure_user; no row is pending', async () => {
    const queries: string[] = [];
    const fake = {
      query: (sql: string) => {
        queries.push(sql);
        return Promise.resolve({
          rows: [sql.includes('resolve_user') ? { user_id: ULID_A } : { status: null }],
        });
      },
    } as unknown as pg.Pool;
    const started = await startTestClient(UserDirectory, (r) => registerUsers(r, fake));
    try {
      const res = await started.client.resolveUser({ issuer: 'i', subject: 's' });
      expect(res).toMatchObject({ userId: ULID_A, status: 'pending' });
      expect(queries).toHaveLength(2);
      expect(queries.join('\n')).toContain('registry.get_account_status');
      expect(queries.join('\n')).not.toContain('ensure_user');
    } finally {
      await started.server.close();
    }
  });

  it('passes the request cap as the last argument p_cap of ensure_user and decide_account', async () => {
    const original = process.env.MAGNET_ADMIN_EMAILS;
    process.env.MAGNET_ADMIN_EMAILS = 'a@x.io';
    const calls: { sql: string; params: unknown[] }[] = [];
    const row = { id: ULID_B, username: 'b', default_agent_id: null, created: true, status: 'x' };
    const fake = {
      query: (sql: string, params: unknown[]) => {
        calls.push({ sql, params });
        return Promise.resolve({ rows: [row] });
      },
    } as unknown as pg.Pool;
    const started = await startTestClient(UserDirectory, (r) => registerUsers(r, fake));
    try {
      await started.client.ensureUser({
        issuer: 'i',
        subject: 's',
        preferredUsername: 'b',
        cap: 3,
      });
      const ok = { actorUserId: ULID_A, actorEmail: 'a@x.io', actorEmailVerified: true };
      await started.client.decideAccount({ ...ok, targetUserId: ULID_B, approve: true, cap: 0 });
      expect(calls[0]?.sql).toContain('registry.ensure_user($1, $2, $3, $4, $5, $6, $7, $8, $9)');
      expect(calls[0]?.params).toHaveLength(9);
      expect(calls[0]?.params[8]).toBe(3);
      expect(calls[1]?.sql).toContain('registry.decide_account($1, $2, $3, $4)');
      expect(calls[1]?.params).toEqual([ULID_A, ULID_B, 'approved', 0]);
    } finally {
      await started.server.close();
      if (original === undefined) delete process.env.MAGNET_ADMIN_EMAILS;
      else process.env.MAGNET_ADMIN_EMAILS = original;
    }
  });

  it('maps SQLSTATE MA001 (not the message text) to ResourceExhausted account_cap_reached', async () => {
    const original = process.env.MAGNET_ADMIN_EMAILS;
    process.env.MAGNET_ADMIN_EMAILS = 'a@x.io';
    const errors = [
      Object.assign(new Error('cap message reworded'), { code: 'MA001' }),
      new Error('account_cap_reached'),
    ];
    const fake = { query: () => Promise.reject(errors.shift()) } as unknown as pg.Pool;
    const started = await startTestClient(UserDirectory, (r) => registerUsers(r, fake));
    const ok = { actorUserId: ULID_A, actorEmail: 'a@x.io', actorEmailVerified: true };
    const approve = () =>
      started.client.decideAccount({ ...ok, targetUserId: ULID_B, approve: true, cap: 1 });
    try {
      const capped = ConnectError.from(await approve().catch((e: unknown) => e));
      expect(capped).toMatchObject({
        code: Code.ResourceExhausted,
        rawMessage: 'account_cap_reached',
      });
      expect(await codeOf(approve())).not.toBe(Code.ResourceExhausted);
    } finally {
      await started.server.close();
      if (original === undefined) delete process.env.MAGNET_ADMIN_EMAILS;
      else process.env.MAGNET_ADMIN_EMAILS = original;
    }
  });

  it('lists rejected accounts via list_rejected_accounts without the display name', async () => {
    const original = process.env.MAGNET_ADMIN_EMAILS;
    process.env.MAGNET_ADMIN_EMAILS = 'a@x.io';
    const queries: string[] = [];
    const fake = {
      query: (sql: string) => {
        queries.push(sql);
        return Promise.resolve({
          rows: [
            {
              user_id: ULID_B,
              username: 'bob',
              email: 'b@x.io',
              email_verified: false,
              signed_up_at: new Date(0),
              status: 'rejected',
            },
          ],
        });
      },
    } as unknown as pg.Pool;
    const started = await startTestClient(UserDirectory, (r) => registerUsers(r, fake));
    try {
      const ok = { actorUserId: ULID_A, actorEmail: 'a@x.io', actorEmailVerified: true };
      const { accounts } = await started.client.listPendingAccounts({ ...ok, status: 'rejected' });
      expect(queries[0]).toContain('list_rejected_accounts');
      expect(accounts[0]).toMatchObject({
        userId: ULID_B,
        username: 'bob',
        email: 'b@x.io',
        emailVerified: false,
        signedUpAt: '1970-01-01T00:00:00.000Z',
      });
      expect('name' in (accounts[0] ?? {})).toBe(false);
      expect(await codeOf(started.client.listPendingAccounts({ ...ok, status: 'approved' }))).toBe(
        Code.InvalidArgument,
      );
      expect(
        await codeOf(started.client.decideAccount({ ...ok, targetUserId: ULID_A, approve: true })),
      ).toBe(Code.InvalidArgument);
    } finally {
      await started.server.close();
      if (original === undefined) delete process.env.MAGNET_ADMIN_EMAILS;
      else process.env.MAGNET_ADMIN_EMAILS = original;
    }
  });
});

describe('UserDirectory validation', () => {
  it('rejects empty identity', async () => {
    const err = await client.resolveUser({ issuer: '', subject: 's' }).catch((e: unknown) => e);
    expect(ConnectError.from(err).code).toBe(Code.InvalidArgument);
  });
});
