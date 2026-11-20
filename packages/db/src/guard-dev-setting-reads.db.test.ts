import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import { dbUrl, fixture } from './__fixtures__/db.js';
import { PLAN_OWNER_ROLE, asRole, planTx } from './__fixtures__/plan.js';

const GUARD_ROLE = 'policy_owner';
const U = fixture('GRA');
const OTHER = fixture('GRV');
const AGENT = fixture('GRG');
const STORE_SQL = `INSERT INTO runtime.dev_setting (user_id, scope, scope_id, key, value)
  VALUES ($1, $2, $3, $4, $5::jsonb)`;

/** Seeds one store row as the store owner; `value` is JSON text; an empty `scopeId` is the user's. */
async function put(c: pg.Client, user: string, scopeId: string, key: string, value: unknown) {
  await asRole(c, PLAN_OWNER_ROLE, user);
  const scope = scopeId === '' ? 'user' : 'agent';
  await c.query(STORE_SQL, [user, scope, scopeId, key, JSON.stringify(value)]);
}

/** policy.dev_registry_hosts as the Guard for `user`. */
async function hosts(c: pg.Client, user: string): Promise<string[]> {
  await asRole(c, GUARD_ROLE, user);
  const res = await c.query<{ h: string }>('SELECT h FROM policy.dev_registry_hosts() h');
  return res.rows.map((r) => r.h);
}

/** policy.dev_job_minutes_max as the Guard for `user`. */
async function minutes(c: pg.Client, user: string, agent: string | null) {
  await asRole(c, GUARD_ROLE, user);
  const res = await c.query<{ m: number | null }>('SELECT policy.dev_job_minutes_max($1) AS m', [
    agent,
  ]);
  return res.rows[0]!.m;
}

describe.skipIf(!dbUrl)('Guard dev setting reads (0213, integration)', () => {
  it("answers the user's hosts only, in order", () =>
    planTx(async (c) => {
      expect(await hosts(c, U)).toEqual([]);
      await put(c, U, '', 'registry_hosts', ['registry.example.org', 'a.example.org']);
      await put(c, OTHER, '', 'registry_hosts', ['other.example.org']);
      expect(await hosts(c, U)).toEqual(['registry.example.org', 'a.example.org']);
      expect(await hosts(c, OTHER)).toEqual(['other.example.org']);
    }));

  it.each([
    ['an upper-case name', ['ok.example.org', 'Registry.example.org']],
    ['an IP literal', ['ok.example.org', '10.0.0.1']],
    ['a name with a port', ['ok.example.org', 'registry.example.org:5000']],
    ['localhost', ['ok.example.org', 'localhost']],
    ['a duplicate', ['ok.example.org', 'ok.example.org']],
    ['a non-string element', ['ok.example.org', 5]],
    ['21 hosts', Array.from({ length: 21 }, (_, i) => `h${i}.example.org`)],
  ])('a stored list with %s yields no host at all', (_name, list) =>
    planTx(async (c) => {
      await put(c, U, '', 'registry_hosts', list);
      expect(await hosts(c, U)).toEqual([]);
    }),
  );

  it('a stored string or object yields nothing', () =>
    planTx(async (c) => {
      await put(c, U, '', 'registry_hosts', 'registry.example.org');
      expect(await hosts(c, U)).toEqual([]);
    }));

  it('an agent-scope row is never read', () =>
    planTx(async (c) => {
      await put(c, U, AGENT, 'registry_hosts', ['agent.example.org']);
      expect(await hosts(c, U)).toEqual([]);
    }));

  it('no user, no host', () =>
    planTx(async (c) => {
      await put(c, U, '', 'registry_hosts', ['registry.example.org']);
      expect(await hosts(c, '')).toEqual([]);
    }));

  it('the minutes cap: nothing stored, a user value, an agent override, a stored 0', () =>
    planTx(async (c) => {
      expect(await minutes(c, U, AGENT)).toBe(120);
      await put(c, U, '', 'job_minutes_max', 45);
      expect(await minutes(c, U, AGENT)).toBe(45);
      expect(await minutes(c, U, null)).toBe(45);
      expect(await minutes(c, U, 'not-a-ulid')).toBe(45);
      await put(c, U, AGENT, 'job_minutes_max', 10);
      expect(await minutes(c, U, AGENT)).toBe(10);
      expect(await minutes(c, U, fixture('GRH'))).toBe(45);
      expect(await minutes(c, OTHER, AGENT)).toBe(120);
    }));

  it('a stored 0 reads as the default, an invalid agent row as the user row', () =>
    planTx(async (c) => {
      await put(c, U, '', 'job_minutes_max', 0);
      expect(await minutes(c, U, AGENT)).toBe(120);
      await put(c, OTHER, '', 'job_minutes_max', 30);
      await put(c, OTHER, AGENT, 'job_minutes_max', 0);
      expect(await minutes(c, OTHER, AGENT)).toBe(30);
    }));

  it('no user: no answer, never a cap', () =>
    planTx(async (c) => {
      expect(await minutes(c, '', AGENT)).toBeNull();
    }));
});
