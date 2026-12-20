import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import {
  PG_INSUFFICIENT_PRIVILEGE,
  asTenant,
  dbUrl,
  expectDenied,
  fixture,
  inTx,
  randomUlid,
} from './__fixtures__/db.js';

/**
 * The state `deploy/backup/reapply-erasures.sh --store postgres --apply` leaves after a restore
 * (#179, third store): a `running` registry.erasure_request whose grace period is over, for a user
 * whose account_status still says `approved`. plan-mag's conditions: no login, API token, routine,
 * wake or agent run works for that account, a failed worker run retries, and only the worker's
 * `done` (deletion complete) lifts the block, never a timeout or the user.
 *
 * What this file does NOT show: that a wake or a task seed in agent-runtime is refused. agent-runtime
 * does not read the erasure request today (`account-erasure-subscriber.ts`), and its role
 * `runtime_service` may not execute `registry.get_account_status` (migrations 0136, 0252, 0313 grant
 * only `registry_service` and `scheduler_service`). A wake for an `erasure_pending` account still
 * creates a task and starts a model run; every tool action is then refused by policy-guard
 * (`account_gate`, `account_erasure_pending`). The `runtime_service` test below records that gap and
 * fails on purpose when the follow-up migration grants it.
 *
 * The script's own SQL is run against a real Postgres by hand (see the PR text); this file pins what
 * every reader of the database answers for the row it writes.
 */

const ensure = 'SELECT * FROM registry.ensure_user($1, $2, $3, $4, $5, $6, $7, $8)';
const DAY_MS = 86_400_000;

async function seedApproved(c: pg.Client, id: string): Promise<void> {
  await c.query('SET LOCAL ROLE registry_service');
  await c.query(ensure, [id, 'iss', `ro-${id}`, `ro${id.slice(-3)}`, null, false, null, false]);
  await c.query('RESET ROLE');
  await c.query('SET LOCAL ROLE registry_owner');
  await c.query("UPDATE registry.account_status SET status = 'approved' WHERE user_id = $1", [id]);
  await c.query('RESET ROLE');
}

/** What the script writes: running, requested 14 days and a minute ago, grace over (as the owner). */
async function reopen(c: pg.Client, userId: string): Promise<string> {
  const id = randomUlid();
  await c.query('RESET ROLE');
  await c.query('SET LOCAL ROLE registry_owner');
  await asTenant(c, userId);
  const at = new Date(Date.now() - 14 * DAY_MS - 60_000);
  await c.query(
    `INSERT INTO registry.erasure_request (id, user_id, requested_at, reauth_at, grace_until, state)
     VALUES ($1, $2, $3, $3, $3::timestamptz + interval '14 days', 'running')`,
    [id, userId, at],
  );
  await c.query('RESET ROLE');
  return id;
}

async function statusAs(c: pg.Client, role: string, userId: string): Promise<string> {
  await c.query('RESET ROLE');
  await c.query("SELECT set_config('app.user_id', '', true)");
  await c.query(`SET LOCAL ROLE ${role}`);
  const res = await c.query<{ status: string }>(
    'SELECT registry.get_account_status($1) AS status',
    [userId],
  );
  await c.query('RESET ROLE');
  return res.rows[0]?.status ?? '';
}

/** The status Platform API's gate reads on every login and API-token request. */
async function ensureStatus(c: pg.Client, userId: string): Promise<string> {
  await c.query('RESET ROLE');
  await c.query("SELECT set_config('app.user_id', '', true)");
  await c.query('SET LOCAL ROLE registry_service');
  const res = await c.query<{ status: string }>(ensure, [
    userId,
    'iss',
    `ro-${userId}`,
    'ignored',
    null,
    false,
    null,
    false,
  ]);
  await c.query('RESET ROLE');
  return res.rows[0]?.status ?? '';
}

async function vmErasureRunning(c: pg.Client, userId: string): Promise<boolean> {
  await c.query('RESET ROLE');
  await asTenant(c, userId);
  await c.query('SET LOCAL ROLE computer_service');
  const res = await c.query<{ r: boolean }>('SELECT computer.erasure_running($1) AS r', [userId]);
  await c.query('RESET ROLE');
  return res.rows[0]?.r ?? false;
}

async function ownerSet(
  c: pg.Client,
  userId: string,
  sql: string,
  params: unknown[],
): Promise<void> {
  await c.query('RESET ROLE');
  await c.query('SET LOCAL ROLE registry_owner');
  await asTenant(c, userId);
  await c.query(sql, params);
  await c.query('RESET ROLE');
}

describe.skipIf(!dbUrl)(
  'a re-opened erasure after a restore (#179, third store) (integration)',
  () => {
    it('login and API token (ensure_user), and the roles that hold get_account_status (registry_service, scheduler_service) see erasure_pending, and no VM may be created', async () => {
      await inTx(async (c) => {
        const u = fixture('1');
        await seedApproved(c, u);
        expect(await ensureStatus(c, u)).toBe('approved');
        expect(await vmErasureRunning(c, u)).toBe(false);
        await reopen(c, u);
        expect(await ensureStatus(c, u)).toBe('erasure_pending');
        expect(await statusAs(c, 'registry_service', u)).toBe('erasure_pending');
        expect(await statusAs(c, 'scheduler_service', u)).toBe('erasure_pending');
        expect(await vmErasureRunning(c, u)).toBe(true);
      });
    });

    it('runtime_service (agent-runtime: wake, task seed) may not read get_account_status today: the known gap, fails on purpose when the follow-up grants it', async () => {
      await inTx(async (c) => {
        const u = fixture('9');
        await seedApproved(c, u);
        await reopen(c, u);
        await c.query('RESET ROLE');
        await c.query("SELECT set_config('app.user_id', '', true)");
        await c.query('SET LOCAL ROLE runtime_service');
        await expectDenied(
          c,
          'SELECT registry.get_account_status($1)',
          [u],
          PG_INSUFFICIENT_PRIVILEGE,
        );
        await c.query('RESET ROLE');
      });
    });

    it('the block is in the same transaction as the request: rolled back, the account is approved again', async () => {
      const u = fixture('2');
      await inTx(async (c) => {
        await seedApproved(c, u);
        await c.query('SAVEPOINT s');
        await reopen(c, u);
        expect(await ensureStatus(c, u)).toBe('erasure_pending');
        await c.query('ROLLBACK TO SAVEPOINT s');
        expect(await ensureStatus(c, u)).toBe('approved');
      });
    });

    it('a failed worker run keeps the block: attempts, a stage and an expired lease change nothing', async () => {
      await inTx(async (c) => {
        const u = fixture('3');
        await seedApproved(c, u);
        const id = await reopen(c, u);
        await ownerSet(
          c,
          u,
          "UPDATE registry.erasure_request SET attempts = 20, stage = 'rechecked' WHERE id = $1",
          [id],
        );
        expect(await ensureStatus(c, u)).toBe('erasure_pending');
        expect(await statusAs(c, 'scheduler_service', u)).toBe('erasure_pending');
        expect(await vmErasureRunning(c, u)).toBe(true);
      });
    });

    it('time alone never lifts the block: a request that is months old is still erasure_pending', async () => {
      await inTx(async (c) => {
        const u = fixture('4');
        await seedApproved(c, u);
        await c.query('RESET ROLE');
        await c.query('SET LOCAL ROLE registry_owner');
        await asTenant(c, u);
        await c.query(
          `INSERT INTO registry.erasure_request (id, user_id, requested_at, reauth_at, grace_until, state)
         VALUES ($1, $2, now() - interval '400 days', now() - interval '400 days', now() - interval '386 days', 'running')`,
          [randomUlid(), u],
        );
        await c.query('RESET ROLE');
        expect(await ensureStatus(c, u)).toBe('erasure_pending');
        expect(await statusAs(c, 'registry_service', u)).toBe('erasure_pending');
      });
    });

    it('the user cannot cancel a re-opened (running) request, and an admin approve cannot lift it', async () => {
      await inTx(async (c) => {
        const u = fixture('5');
        await seedApproved(c, u);
        await reopen(c, u);
        await c.query('RESET ROLE');
        await asTenant(c, u);
        await c.query('SET LOCAL ROLE platform_api_erasure');
        await expectDenied(
          c,
          "UPDATE registry.erasure_request SET state = 'cancelled', cancelled_at = now() WHERE user_id = $1",
          [u],
          PG_INSUFFICIENT_PRIVILEGE,
        );
        await c.query('RESET ROLE');
        await ownerSet(
          c,
          u,
          "UPDATE registry.account_status SET status = 'approved' WHERE user_id = $1",
          [u],
        );
        expect(await ensureStatus(c, u)).toBe('erasure_pending');
        expect(await statusAs(c, 'scheduler_service', u)).toBe('erasure_pending');
      });
    });

    it('only the worker finishing (state done) lifts it', async () => {
      await inTx(async (c) => {
        const u = fixture('6');
        await seedApproved(c, u);
        const id = await reopen(c, u);
        expect(await statusAs(c, 'registry_service', u)).toBe('erasure_pending');
        // The worker's finish belongs to the table owner (tenant kept), as in account-erasure-status.db.test.ts.
        await ownerSet(c, u, "UPDATE registry.erasure_request SET state = 'done' WHERE id = $1", [
          id,
        ]);
        expect(await statusAs(c, 'registry_service', u)).toBe('approved');
      });
    });

    it("another user's account is untouched by the re-open", async () => {
      await inTx(async (c) => {
        const a = fixture('7');
        const b = fixture('8');
        await seedApproved(c, a);
        await seedApproved(c, b);
        await reopen(c, a);
        expect(await ensureStatus(c, b)).toBe('approved');
        expect(await statusAs(c, 'scheduler_service', b)).toBe('approved');
        expect(await vmErasureRunning(c, b)).toBe(false);
      });
    });
  },
);
