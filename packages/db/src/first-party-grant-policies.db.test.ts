import { FIRST_PARTY_TOOL_SEEDS } from '@magnet/api-contract';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  A,
  B,
  asTenant,
  dbUrl,
  expectDenied,
  PG_UNIQUE_VIOLATION,
  randomUlid,
} from './__fixtures__/db.js';
import { migrate } from './migrate.js';

const RLS_VIOLATION = '42501';
const GRANT_SQL = `INSERT INTO policy."grant" (agent_id, tool_id, mode, user_id)
  VALUES ($1, $2, 'allow', $3)`;

describe.skipIf(!dbUrl)('first-party grant policies (integration)', () => {
  let c: pg.Client;

  beforeAll(async () => {
    await migrate(dbUrl);
    c = new pg.Client({ connectionString: dbUrl });
    await c.connect();
  });

  afterAll(async () => {
    await c.end();
  });

  async function asRole(role: string, user: string): Promise<void> {
    await c.query('RESET ROLE');
    await asTenant(c, user);
    await c.query(`SET LOCAL ROLE ${role}`);
  }

  it('lets the registry insert and delete a tenant grant, and not touch another tenant', async () => {
    await c.query('BEGIN');
    try {
      const agent = randomUlid();
      await asRole('registry_service', A);
      await c.query(GRANT_SQL, [agent, 'web_fetch', A]);
      const own = await c.query('SELECT 1 FROM policy."grant" WHERE agent_id = $1', [agent]);
      expect(own.rows).toHaveLength(1);
      await expectDenied(c, GRANT_SQL, [agent, 'web_fetch', B], RLS_VIOLATION);
      await asTenant(c, B);
      const del = await c.query('DELETE FROM policy."grant" WHERE agent_id = $1', [agent]);
      expect(del.rowCount).toBe(0);
      await asTenant(c, A);
      const del2 = await c.query('DELETE FROM policy."grant" WHERE agent_id = $1', [agent]);
      expect(del2.rowCount).toBe(1);
    } finally {
      await c.query('ROLLBACK');
    }
  });

  it('lets the registry insert and delete a grant for each first-party tool', async () => {
    for (const id of FIRST_PARTY_TOOL_SEEDS.map((s) => s.id)) {
      await c.query('BEGIN');
      try {
        const agent = randomUlid();
        await asRole('registry_service', A);
        await c.query(GRANT_SQL, [agent, id, A]);
        const del = await c.query('DELETE FROM policy."grant" WHERE agent_id = $1', [agent]);
        expect(del.rowCount).toBe(1);
      } finally {
        await c.query('ROLLBACK');
      }
    }
  });

  it('refuses a registry grant for any other tool, a look-alike or a NULL tool', async () => {
    await c.query('BEGIN');
    try {
      const agent = randomUlid();
      await asRole('registry_service', A);
      for (const tool of ['custom-tool', 'web_fetch2', null]) {
        await expectDenied(c, GRANT_SQL, [agent, tool, A], RLS_VIOLATION);
      }
    } finally {
      await c.query('ROLLBACK');
    }
  });

  it('deletes only first-party grants as the registry', async () => {
    await c.query('BEGIN');
    try {
      const agent = randomUlid();
      await asRole('policy_owner', A);
      await c.query(GRANT_SQL, [agent, 'custom-tool', A]);
      await c.query(GRANT_SQL, [agent, 'web_search', A]);
      await asRole('registry_service', A);
      const del = await c.query('DELETE FROM policy."grant" WHERE agent_id = $1', [agent]);
      expect(del.rowCount).toBe(1);
      const left = await c.query<{ tool_id: string }>(
        'SELECT tool_id FROM policy."grant" WHERE agent_id = $1',
        [agent],
      );
      expect(left.rows).toEqual([{ tool_id: 'custom-tool' }]);
    } finally {
      await c.query('ROLLBACK');
    }
  });

  it('leaves other roles free to write non-first-party grants', async () => {
    await c.query('BEGIN');
    try {
      const agent = randomUlid();
      await asRole('policy_owner', A);
      await c.query(GRANT_SQL, [agent, 'custom-tool', A]);
      const del = await c.query('DELETE FROM policy."grant" WHERE agent_id = $1', [agent]);
      expect(del.rowCount).toBe(1);
    } finally {
      await c.query('ROLLBACK');
    }
  });

  it('ties the restrictive policies to the first-party seed ids', async () => {
    const res = await c.query<{ policyname: string; permissive: string; expr: string }>(
      `SELECT policyname, permissive, COALESCE(qual, with_check) AS expr FROM pg_policies
        WHERE schemaname = 'policy' AND tablename = 'grant'
          AND policyname IN ('registry_first_party_insert', 'registry_first_party_delete')`,
    );
    expect(res.rows).toHaveLength(2);
    for (const row of res.rows) {
      expect(row.permissive).toBe('RESTRICTIVE');
      const literals = [...row.expr.matchAll(/'([^']*)'/g)].map((m) => m[1]).sort();
      // The insert policy also pins mode = 'allow' (0112).
      const allow = row.policyname === 'registry_first_party_insert' ? ['allow'] : [];
      expect(literals).toEqual([...FIRST_PARTY_TOOL_SEEDS.map((s) => s.id), ...allow].sort());
    }
  });

  it('keeps one first-party grant per user, agent and tool', async () => {
    await c.query('BEGIN');
    try {
      const agent = randomUlid();
      await asRole('registry_service', A);
      await c.query(GRANT_SQL, [agent, 'files', A]);
      await expectDenied(c, GRANT_SQL, [agent, 'files', A], PG_UNIQUE_VIOLATION);
      const res = await c.query(
        `INSERT INTO policy."grant" (agent_id, tool_id, mode, user_id)
         VALUES ($1, 'files', 'allow', $2) ON CONFLICT DO NOTHING`,
        [agent, A],
      );
      expect(res.rowCount).toBe(0);
    } finally {
      await c.query('ROLLBACK');
    }
  });
});
