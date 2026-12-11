import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  A,
  asTenant,
  dbUrl,
  expectDenied,
  lockMigrationDdl,
  randomUlid,
  reapplyMigrationSql,
} from './__fixtures__/db.js';
import { migrate, migrationsDir } from './migrate.js';

const MIGRATION = readFileSync(resolve(migrationsDir, '0222_grant_actions.sql'), 'utf8');
const RLS_VIOLATION = '42501';
const spec = (tools: unknown): object => ({ instructions: 'x', tools });

describe.skipIf(!dbUrl)('grant actions migration 0222 (integration)', () => {
  let c: pg.Client;

  beforeAll(async () => {
    await migrate(dbUrl);
    c = new pg.Client({ connectionString: dbUrl });
    await c.connect();
  });
  afterAll(async () => {
    await c.end();
  });

  async function seedAgent(tools: unknown, active = 1): Promise<string> {
    const agent = randomUlid();
    await asTenant(c, A);
    await c.query(
      'INSERT INTO registry."user" (id, username) VALUES ($1, $2) ON CONFLICT DO NOTHING',
      [A, `ga-${A}`],
    );
    await c.query(
      "INSERT INTO registry.agent (id, owner_id, status, active_definition_version) VALUES ($1, $2, 'active', $3)",
      [agent, A, active],
    );
    await c.query(
      'INSERT INTO registry.agent_definition (agent_id, version, spec) VALUES ($1, 1, $2)',
      [agent, JSON.stringify(spec(tools))],
    );
    return agent;
  }

  const grant = (agent: string, tool: string): Promise<unknown> =>
    c.query(
      `INSERT INTO policy."grant" (agent_id, tool_id, mode, user_id) VALUES ($1, $2, 'allow', $3)`,
      [agent, tool, A],
    );

  const actionsOf = async (agent: string): Promise<Record<string, string[] | null>> => {
    await asTenant(c, A);
    const r = await c.query<{ tool_id: string; actions: string[] | null }>(
      'SELECT tool_id, actions FROM policy."grant" WHERE agent_id = $1',
      [agent],
    );
    return Object.fromEntries(r.rows.map((x) => [x.tool_id, x.actions?.slice().sort() ?? null]));
  };

  it('backfills the allowlist actions, unions duplicate entries, leaves unmatched grants NULL', async () => {
    await c.query('BEGIN');
    try {
      // The migration is re-applied after the seed: lock before any table is touched.
      await lockMigrationDdl(c);
      const agent = await seedAgent([
        { tool_id: 'files', version: 1, actions: ['read', 'list'] },
        { tool_id: 'files', version: 1, actions: ['read', 'write'] },
        { tool_id: 'web_fetch', version: 1 },
        { tool_id: 'other', version: 1, actions: 'nope' },
      ]);
      for (const t of ['files', 'web_fetch', 'other', 'gone']) await grant(agent, t);
      await reapplyMigrationSql(c, MIGRATION);
      expect(await actionsOf(agent)).toEqual({
        files: ['list', 'read', 'write'],
        web_fetch: [],
        other: [],
        gone: null,
      });
      // idempotent: a second run changes nothing.
      await reapplyMigrationSql(c, MIGRATION);
      expect((await actionsOf(agent)).files).toEqual(['list', 'read', 'write']);
    } finally {
      await c.query('ROLLBACK');
    }
  });

  // Migration 0222_grant_actions bounded the insert, 0222_web_reach_tools (which sorts after it)
  // redefined the policy without the bound; 0259 restores it. This runs on the fully migrated schema.
  it('bounds the actions of an INSERT by registry_service: no NULL element, at most 100', async () => {
    const insert = `INSERT INTO policy."grant" (agent_id, tool_id, mode, user_id, actions)
                    VALUES ($1, 'files', 'allow', $2, $3::text[])`;
    const actions = (n: number): string[] => Array.from({ length: n }, (_, i) => `a${i}`);
    await c.query('BEGIN');
    try {
      await asTenant(c, A);
      await c.query('SET LOCAL ROLE registry_service');
      await c.query(insert, [randomUlid(), A, actions(100)]);
      await c.query(insert, [randomUlid(), A, null]);
      await expectDenied(c, insert, [randomUlid(), A, actions(101)], RLS_VIOLATION);
      await expectDenied(c, insert, [randomUlid(), A, ['read', null]], RLS_VIOLATION);
    } finally {
      await c.query('ROLLBACK');
    }
  });

  it('lets registry_service write actions, but refuses NULL elements and changing other columns', async () => {
    await c.query('BEGIN');
    try {
      const agent = await seedAgent([{ tool_id: 'files', version: 1, actions: ['read'] }]);
      await asTenant(c, A);
      await c.query('SET LOCAL ROLE registry_service');
      await c.query(
        `INSERT INTO policy."grant" (agent_id, tool_id, mode, user_id, actions)
         VALUES ($1, 'files', 'allow', $2, ARRAY['read'])`,
        [agent, A],
      );
      await c.query(
        `UPDATE policy."grant" SET actions = ARRAY['read','list'] WHERE agent_id = $1`,
        [agent],
      );
      await expectDenied(
        c,
        `UPDATE policy."grant" SET actions = ARRAY['x', NULL] WHERE agent_id = $1`,
        [agent],
        RLS_VIOLATION,
      );
      await expectDenied(
        c,
        `UPDATE policy."grant" SET mode = 'deny' WHERE agent_id = $1`,
        [agent],
        RLS_VIOLATION,
      );
      await expectDenied(
        c,
        `UPDATE policy."grant" SET actions = NULL WHERE agent_id = $1`,
        [agent],
        RLS_VIOLATION,
      );
    } finally {
      await c.query('ROLLBACK');
    }
  });
});
