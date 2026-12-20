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

export async function as<T>(c: pg.Client, role: string, fn: () => Promise<T>): Promise<T> {
  await c.query(`SET LOCAL ROLE ${role}`);
  const out = await fn();
  await c.query('RESET ROLE');
  return out;
}

const NAME_TAIL = 10;
export const nameOf = (s: string): string => `cap${fixture(s).slice(-NAME_TAIL)}`;

export async function signIn(c: pg.Client, s: string, cap: Cap, email?: string): Promise<string> {
  const params = [fixture(s), 'iss', `cap-${s}`, nameOf(s), email ?? null, true, null, true, cap];
  const res = await as(c, 'registry_service', () => c.query<{ status: string }>(ENSURE, params));
  return res.rows[0]?.status ?? '';
}

export async function signUpPending(c: pg.Client, s: string): Promise<void> {
  const params = [fixture(s), 'iss', `cap-${s}`, nameOf(s), null, false, null, false, null];
  await as(c, 'registry_service', () => c.query(ENSURE, params));
}

export async function decide(c: pg.Client, s: string, status: string, cap: Cap): Promise<void> {
  await as(c, 'registry_service', () => c.query(DECIDE, [ACTOR, fixture(s), status, cap]));
}

export async function expectCapReached(c: pg.Client, fn: () => Promise<unknown>): Promise<void> {
  await c.query('SAVEPOINT cap');
  await expect(fn()).rejects.toMatchObject(CAP_REACHED);
  await c.query('ROLLBACK TO SAVEPOINT cap');
}

export async function apply(c: pg.Client, cap: Cap, emails: string[]): Promise<void> {
  await as(c, 'platform_api_license', () => c.query(APPLY, [cap, emails]));
}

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

export async function approvedCount(c: pg.Client): Promise<number> {
  const res = await as(c, 'registry_service', () =>
    c.query<{ approved: number }>('SELECT approved FROM registry.count_accounts()'),
  );
  return Number(res.rows[0]?.approved);
}
