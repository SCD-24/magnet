import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import {
  A,
  B,
  NO_TENANT,
  PG_INSUFFICIENT_PRIVILEGE,
  asTenant,
  dbUrl,
  expectDenied,
  fixture,
  inTx,
} from './__fixtures__/db.js';

const AGENT_A = fixture('5A');
const AGENT_B = fixture('5B');
const SEEDED: [string, string][] = [
  [A, AGENT_A],
  [B, AGENT_B],
];

/** Seed a user, agent and definition per tenant as the table owner (no handle: it is UNIQUE). */
async function seed(c: pg.Client): Promise<void> {
  for (const [user, agent] of SEEDED) {
    await c.query('RESET ROLE');
    await asTenant(c, user);
    await c.query('SET LOCAL ROLE registry_owner');
    await c.query(
      `INSERT INTO registry."user" (id, username) VALUES ($1::public.ulid, 'rls-' || $1::text)`,
      [user],
    );
    await c.query(
      `INSERT INTO registry.agent (id, owner_id, status, active_definition_version)
       VALUES ($1, $2, 'active', 1)`,
      [agent, user],
    );
    await c.query(
      `INSERT INTO registry.agent_definition (agent_id, version, spec) VALUES ($1, 1, '{}')`,
      [agent],
    );
  }
}

/** Drop back to the session role and become `registry_service` for `tenant`. */
async function asService(c: pg.Client, tenant: string): Promise<void> {
  await c.query('RESET ROLE');
  await asTenant(c, tenant);
  await c.query('SET LOCAL ROLE registry_service');
}

const COUNT_SQL = [
  'SELECT count(*)::int AS n FROM registry.agent WHERE id = ANY($1)',
  'SELECT count(*)::int AS n FROM registry.agent_definition WHERE agent_id = ANY($1)',
  'SELECT count(*)::int AS n FROM registry."user" WHERE id = ANY($1)',
];
const SEEDED_AGENTS = [AGENT_A, AGENT_B];
const SEEDED_USERS = [A, B];

/** Count seeded rows visible in each tenant table. */
async function visibleCounts(c: pg.Client): Promise<number[]> {
  const counts: number[] = [];
  for (const [i, sql] of COUNT_SQL.entries()) {
    const ids = i === 2 ? SEEDED_USERS : SEEDED_AGENTS;
    const res = await c.query<{ n: number }>(sql, [ids]);
    counts.push(res.rows[0]?.n ?? -1);
  }
  return counts;
}

describe.skipIf(!dbUrl)('registry RLS (integration)', () => {
  it('shows a tenant only its own agents and definitions', async () => {
    await inTx(async (c) => {
      await seed(c);
      await asService(c, B);
      const agents = await c.query<{ id: string }>(
        'SELECT id FROM registry.agent WHERE id = ANY($1)',
        [SEEDED_AGENTS],
      );
      expect(agents.rows.map((r) => r.id)).toEqual([AGENT_B]);
      const defs = await c.query<{ agent_id: string }>(
        'SELECT agent_id FROM registry.agent_definition WHERE agent_id = ANY($1)',
        [SEEDED_AGENTS],
      );
      expect(defs.rows.map((r) => r.agent_id)).toEqual([AGENT_B]);
      const other = await c.query('SELECT id FROM registry.agent WHERE id = $1', [AGENT_A]);
      expect(other.rowCount).toBe(0);
    });
  });

  it('denies cross-tenant writes and leaves the other tenant untouched', async () => {
    await inTx(async (c) => {
      await seed(c);
      await asService(c, B);
      await expectDenied(
        c,
        `INSERT INTO registry.agent (id, owner_id, status) VALUES ($1, $2, 'active')`,
        [fixture('5C'), A],
        PG_INSUFFICIENT_PRIVILEGE,
      );
      await expectDenied(
        c,
        `INSERT INTO registry.agent_definition (agent_id, version, spec) VALUES ($1, 2, '{}')`,
        [AGENT_A],
        PG_INSUFFICIENT_PRIVILEGE,
      );
      const pause = await c.query("UPDATE registry.agent SET status = 'paused' WHERE id = $1", [
        AGENT_A,
      ]);
      expect(pause.rowCount).toBe(0);
      const touch = await c.query(
        "UPDATE registry.agent_definition SET created_by = 'x' WHERE agent_id = $1",
        [AGENT_A],
      );
      expect(touch.rowCount).toBe(0);

      await asService(c, A);
      const status = await c.query<{ status: string }>(
        'SELECT status FROM registry.agent WHERE id = $1',
        [AGENT_A],
      );
      expect(status.rows[0]?.status).toBe('active');
    });
  });

  it('does not let registry_owner delete another tenant agent (its read policy is SELECT-only)', async () => {
    await inTx(async (c) => {
      await seed(c);
      await c.query('RESET ROLE');
      await asTenant(c, B);
      await c.query('SET LOCAL ROLE registry_owner');
      const del = await c.query('DELETE FROM registry.agent WHERE id = $1', [AGENT_A]);
      expect(del.rowCount).toBe(0);
      await c.query('RESET ROLE');
      await asTenant(c, A);
      const left = await c.query('SELECT id FROM registry.agent WHERE id = $1', [AGENT_A]);
      expect(left.rowCount).toBe(1);
    });
  });

  it('hides every row when the tenant setting is empty or unset', async () => {
    await inTx(async (c) => {
      await seed(c);
      await asService(c, A);
      expect(await visibleCounts(c)).toEqual([1, 1, 1]);
      await asService(c, NO_TENANT);
      expect(await visibleCounts(c)).toEqual([0, 0, 0]);
    });
    await inTx(async (c) => {
      await c.query('SET LOCAL ROLE registry_service');
      expect(await visibleCounts(c)).toEqual([0, 0, 0]);
    });
  });
});
