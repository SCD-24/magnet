/**
 * Shared helpers for the account cap db tests (0250, 0251): the sign-in, decide and apply calls
 * each made as the role that runs them in production, and accounts seeded as registry_owner with
 * an explicit decision time so the cap order is known.
 */
import type pg from 'pg';
import { expect } from 'vitest';
import { fixture } from './db.js';

export const ENSURE = 'SELECT * FROM registry.ensure_user($1, $2, $3, $4, $5, $6, $7, $8, $9)';
export const DECIDE = 'SELECT registry.decide_account($1, $2, $3, $4)';
export const APPLY = 'SELECT registry.apply_account_cap($1, $2)';
export const CAP_REACHED = { code: 'MA001', message: 'account_cap_reached' };
export const ACTOR = fixture('Y');
export const MAX_LOCK_POLLS = 20000;

export type Cap = number | null;

/**
 * Runs `fn` as `role` inside the open transaction, then resets the role. On an error the
 * transaction is aborted; the caller's ROLLBACK TO SAVEPOINT (or ROLLBACK) undoes the role.
 */
export async function as<T>(c: pg.Client, role: string, fn: () => Promise<T>): Promise<T> {
  await c.query(`SET LOCAL ROLE ${role}`);
  const out = await fn();
  await c.query('RESET ROLE');
  return out;
}

/** Characters of the fixture id kept in a username. */
const NAME_TAIL = 10;
/** Username unique to this file's salt, so parallel files never wait on each other's index. */
export const nameOf = (s: string): string => `cap${fixture(s).slice(-NAME_TAIL)}`;

/** The sign-in path as registry_service; returns the status ensure_user answered. */
export async function signIn(c: pg.Client, s: string, cap: Cap, email?: string): Promise<string> {
  const params = [fixture(s), 'iss', `cap-${s}`, nameOf(s), email ?? null, true, null, true, cap];
  const res = await as(c, 'registry_service', () => c.query<{ status: string }>(ENSURE, params));
  return res.rows[0]?.status ?? '';
}

/** A non-admin sign-up: a pending account. */
export async function signUpPending(c: pg.Client, s: string): Promise<void> {
  const params = [fixture(s), 'iss', `cap-${s}`, nameOf(s), null, false, null, false, null];
  await as(c, 'registry_service', () => c.query(ENSURE, params));
}

/** decide_account as registry_service, with the cap given. */
export async function decide(c: pg.Client, s: string, status: string, cap: Cap): Promise<void> {
  await as(c, 'registry_service', () => c.query(DECIDE, [ACTOR, fixture(s), status, cap]));
}

/** decide_account (or another call) is refused with the cap SQLSTATE and message. */
export async function expectCapReached(c: pg.Client, fn: () => Promise<unknown>): Promise<void> {
  await c.query('SAVEPOINT cap');
  await expect(fn()).rejects.toMatchObject(CAP_REACHED);
  await c.query('ROLLBACK TO SAVEPOINT cap');
}

/** apply_account_cap as platform_api_license. */
export async function apply(c: pg.Client, cap: Cap, emails: string[]): Promise<void> {
  await as(c, 'platform_api_license', () => c.query(APPLY, [cap, emails]));
}

/**
 * An account written directly as registry_owner with a given status and decision time (which is
 * also its signup time), so the cap order is explicit.
 */
export async function seed(
  c: pg.Client,
  s: string,
  status: string,
  at: string,
  email: string | null = null,
  verified = email !== null,
): Promise<void> {
  await as(c, 'registry_owner', async () => {
    await c.query(
      `INSERT INTO registry."user" (id, username, oidc_issuer, oidc_subject)
       VALUES ($1, $2, 'iss', $3)`,
      [fixture(s), nameOf(s), `cap-${s}`],
    );
    await c.query(
      `INSERT INTO registry.account_status
         (user_id, email, email_verified, status, signed_up_at, decided_at)
       VALUES ($1, $2, $3, $4, $5, $5)`,
      [fixture(s), email, verified, status, at],
    );
  });
}

/** Statuses of the given accounts (undefined when the row is gone), read as registry_owner. */
export async function statuses(c: pg.Client, ss: string[]): Promise<(string | undefined)[]> {
  const res = await as(c, 'registry_owner', () =>
    c.query<{ user_id: string; status: string }>(
      'SELECT user_id, status FROM registry.account_status WHERE user_id = ANY($1)',
      [ss.map(fixture)],
    ),
  );
  const by = new Map(res.rows.map((r) => [r.user_id, r.status]));
  return ss.map((s) => by.get(fixture(s)));
}

/** The approved count from count_accounts, as registry_service. */
export async function approvedCount(c: pg.Client): Promise<number> {
  const res = await as(c, 'registry_service', () =>
    c.query<{ approved: number }>('SELECT approved FROM registry.count_accounts()'),
  );
  return Number(res.rows[0]?.approved);
}
