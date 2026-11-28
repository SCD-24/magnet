import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { Code, ConnectError } from '@connectrpc/connect';
import type { Client } from '@connectrpc/connect';
import { UserDirectory } from '@magnet/guard-proto';
import type { GrpcServer } from '@magnet/service-kit';
import pg from 'pg';
import { startTestClient } from './test-support.js';
import { registerUsers } from './users.js';

const hasDb = Boolean(process.env.DATABASE_URL);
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

const rnd = (): string => Math.random().toString(36).slice(2);
/** A cap above any approved count in the shared test database. */
const NO_CAP = 1_000_000;

describe.skipIf(!hasDb)('UserDirectory (requires DATABASE_URL)', () => {
  const subject = `sub-${Math.random().toString(36).slice(2)}`;
  const issuer = 'https://issuer.test';

  it('ensures then resolves a user, NotFound when unknown', async () => {
    const first = await client.ensureUser({ issuer, subject, preferredUsername: 'Test.User' });
    expect(first.created).toBe(true);
    const again = await client.ensureUser({ issuer, subject, preferredUsername: 'other' });
    expect(again.created).toBe(false);
    expect(again.userId).toBe(first.userId);
    const res = await client.resolveUser({ issuer, subject });
    expect(res.userId).toBe(first.userId);
    const err = await client
      .resolveUser({ issuer, subject: `${subject}-none` })
      .catch((e: unknown) => e);
    expect(ConnectError.from(err).code).toBe(Code.NotFound);
  });

  describe('account approval', () => {
    const original = process.env.MAGNET_ADMIN_EMAILS;
    afterEach(() => {
      if (original === undefined) delete process.env.MAGNET_ADMIN_EMAILS;
      else process.env.MAGNET_ADMIN_EMAILS = original;
    });
    const signUp = (email: string, emailVerified: boolean, name = 'N', cap = NO_CAP) =>
      client.ensureUser({
        issuer,
        subject: `s-${rnd()}`,
        preferredUsername: 'acct',
        email,
        emailVerified,
        name,
        cap,
      });

    const codeOf = async (p: Promise<unknown>): Promise<Code> =>
      ConnectError.from(
        await p.then(
          () => undefined,
          (e: unknown) => e,
        ),
      ).code;
    const decide = (
      actorUserId: string,
      targetUserId: string,
      approve: boolean,
      actorEmail: string,
      actorEmailVerified = true,
      cap = NO_CAP,
    ) =>
      client.decideAccount({
        ...{ actorUserId, targetUserId, approve },
        ...{ actorEmail, actorEmailVerified, cap },
      });

    it('a verified admin email in any case approves a new user; stored data does not depend on the env', async () => {
      const email = `adm-${rnd()}@Example.com`;
      process.env.MAGNET_ADMIN_EMAILS = ` other@x.com, ${email.toLowerCase()} `;
      const res = await signUp(email.toUpperCase(), true);
      expect(res.status).toBe('approved');
      expect('isAdmin' in res).toBe(false);
      // Removing the email from the env changes nothing stored, but the actor loses admin rights.
      process.env.MAGNET_ADMIN_EMAILS = 'someone-else@x.com';
      expect((await client.getAccountStatus({ userId: res.userId })).status).toBe('approved');
      expect(
        await codeOf(
          client.listPendingAccounts({
            actorUserId: res.userId,
            actorEmail: email,
            actorEmailVerified: true,
          }),
        ),
      ).toBe(Code.PermissionDenied);
      const target = await signUp(`t-${rnd()}@example.com`, true);
      expect(await codeOf(decide(res.userId, target.userId, true, email))).toBe(
        Code.PermissionDenied,
      );
    });

    it('an unverified admin email is pending and cannot act as admin', async () => {
      const email = `unv-${rnd()}@example.com`;
      process.env.MAGNET_ADMIN_EMAILS = email;
      const res = await signUp(email, false);
      expect(res.status).toBe('pending');
      const target = await signUp(`t-${rnd()}@example.com`, true);
      expect(await codeOf(decide(res.userId, target.userId, true, email, false))).toBe(
        Code.PermissionDenied,
      );
      expect(
        await codeOf(
          client.listPendingAccounts({
            actorUserId: res.userId,
            actorEmail: email,
            actorEmailVerified: false,
          }),
        ),
      ).toBe(Code.PermissionDenied);
    });

    it('an empty env makes nobody admin', async () => {
      const email = `none-${rnd()}@example.com`;
      process.env.MAGNET_ADMIN_EMAILS = '';
      const res = await signUp(email, true);
      expect(res.status).toBe('pending');
    });

    it('getAccountStatus is read-only and unknown is pending; resolveUser never creates or changes rows', async () => {
      expect((await client.getAccountStatus({ userId: '01ARZ3NDEKTSV4RRFFQ69G5FAX' })).status).toBe(
        'pending',
      );
      const subj = `s-${rnd()}`;
      const err = await client.resolveUser({ issuer, subject: subj }).catch((e: unknown) => e);
      expect(ConnectError.from(err).code).toBe(Code.NotFound);
      // No user was created for the unknown identity: ensureUser creates it now.
      const created = await client.ensureUser({
        issuer,
        subject: subj,
        preferredUsername: 'r',
        email: '',
        emailVerified: false,
        name: '',
      });
      expect(created.created).toBe(true);
      expect((await client.resolveUser({ issuer, subject: subj })).status).toBe('pending');
      expect((await client.getAccountStatus({ userId: created.userId })).status).toBe('pending');
    });

    it('lists pending accounts with username, email, verified flag, signup time, status and id; never the name', async () => {
      process.env.MAGNET_ADMIN_EMAILS = 'root@example.com';
      const email = `pend-${rnd()}@example.com`;
      const created = await signUp(email, false, 'Pending Person');
      const { accounts } = await client.listPendingAccounts({
        actorUserId: created.userId,
        actorEmail: 'root@example.com',
        actorEmailVerified: true,
      });
      const mine = accounts.find((a) => a.userId === created.userId);
      expect(mine).toMatchObject({
        email,
        emailVerified: false,
        username: created.username,
        status: 'pending',
      });
      expect(Number.isNaN(Date.parse(mine?.signedUpAt ?? ''))).toBe(false);
      expect(Object.keys(mine ?? {}).sort()).toEqual(
        [
          '$typeName',
          'email',
          'emailVerified',
          'signedUpAt',
          'status',
          'userId',
          'username',
        ].sort(),
      );
    });

    it('rejected email re-registering stays rejected; admin can later approve', async () => {
      const adminEmail = `root-${rnd()}@example.com`;
      process.env.MAGNET_ADMIN_EMAILS = adminEmail;
      const actor = await signUp(adminEmail, true);
      const email = `rej-${rnd()}@example.com`;
      const first = await signUp(email, true);
      await decide(actor.userId, first.userId, false, adminEmail);
      const again = await signUp(email, true);
      expect(again.status).toBe('rejected');
      await decide(actor.userId, again.userId, true, adminEmail);
      expect((await client.getAccountStatus({ userId: again.userId })).status).toBe('approved');
      const pending = await client.listPendingAccounts({
        actorUserId: actor.userId,
        actorEmail: adminEmail,
        actorEmailVerified: true,
      });
      expect(pending.accounts.some((a) => a.userId === again.userId)).toBe(false);
    });

    it('invalid transitions are FailedPrecondition; actor == target is refused', async () => {
      const adminEmail = `root-${rnd()}@example.com`;
      process.env.MAGNET_ADMIN_EMAILS = adminEmail;
      const actor = await signUp(adminEmail, true);
      const t = await signUp(`t-${rnd()}@example.com`, true);
      await decide(actor.userId, t.userId, true, adminEmail);
      expect(await codeOf(decide(actor.userId, t.userId, true, adminEmail))).toBe(
        Code.FailedPrecondition,
      );
      expect(await codeOf(decide(actor.userId, t.userId, false, adminEmail))).toBe(
        Code.FailedPrecondition,
      );
      expect(await codeOf(decide(actor.userId, actor.userId, true, adminEmail))).toBe(
        Code.InvalidArgument,
      );
    });

    it('the cap reaches the database: at cap 1 (or 0) approving is ResourceExhausted and an admin sign-in is pending', async () => {
      const adminEmail = `root-${rnd()}@example.com`;
      const lateAdmin = `late-${rnd()}@example.com`;
      process.env.MAGNET_ADMIN_EMAILS = `${adminEmail},${lateAdmin}`;
      // At least one approved account exists from here on, so cap 1 is reached.
      const actor = await signUp(adminEmail, true);
      expect(actor.status).toBe('approved');
      const t = await signUp(`t-${rnd()}@example.com`, true);
      for (const cap of [1, 0]) {
        const err = ConnectError.from(
          await decide(actor.userId, t.userId, true, adminEmail, true, cap).catch(
            (e: unknown) => e,
          ),
        );
        expect(err).toMatchObject({
          code: Code.ResourceExhausted,
          rawMessage: 'account_cap_reached',
        });
      }
      expect((await client.getAccountStatus({ userId: t.userId })).status).toBe('pending');
      await decide(actor.userId, t.userId, true, adminEmail);
      expect((await client.getAccountStatus({ userId: t.userId })).status).toBe('approved');
      expect((await signUp(lateAdmin, true, 'N', 1)).status).toBe('pending');
    });

    it('lists rejected accounts separately from pending ones', async () => {
      const adminEmail = `root-${rnd()}@example.com`;
      process.env.MAGNET_ADMIN_EMAILS = adminEmail;
      const actor = await signUp(adminEmail, true);
      const t = await signUp(`t-${rnd()}@example.com`, true);
      await decide(actor.userId, t.userId, false, adminEmail);
      const ask = (status: string) =>
        client.listPendingAccounts({
          actorUserId: actor.userId,
          actorEmail: adminEmail,
          actorEmailVerified: true,
          status,
        });
      expect((await ask('rejected')).accounts.some((a) => a.userId === t.userId)).toBe(true);
      expect((await ask('pending')).accounts.some((a) => a.userId === t.userId)).toBe(false);
    });

    it('decideAccount on an unknown target is NotFound', async () => {
      process.env.MAGNET_ADMIN_EMAILS = 'root@example.com';
      expect(
        await codeOf(
          decide(
            '01ARZ3NDEKTSV4RRFFQ69G5FAV',
            '01ARZ3NDEKTSV4RRFFQ69G5FAW',
            true,
            'root@example.com',
          ),
        ),
      ).toBe(Code.NotFound);
    });
  });
});
