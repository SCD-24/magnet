import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  A,
  asTenant,
  dbUrl,
  lockMigrationDdl,
  randomUlid,
  reapplyMigrationSql,
} from './__fixtures__/db.js';
import { migrate, migrationsDir } from './migrate.js';

const MIGRATION = readFileSync(resolve(migrationsDir, '0223_grant_actions_resync.sql'), 'utf8');
const FORCED_SQL = `SELECT relname, relforcerowsecurity AS forced FROM pg_class WHERE oid IN
  ('registry.agent'::regclass, 'registry.agent_definition'::regclass,
   'policy."grant"'::regclass) ORDER BY relname`;

describe.skipIf(!dbUrl)('grant actions resync migration 0223 (integration, #830)', () => {
  let c: pg.Client;

  beforeAll(async () => {
    await migrate(dbUrl);
    c = new pg.Client({ connectionString: dbUrl });
    await c.connect();
  });
  afterAll(async () => {
    await c.end();
  });

  async function seedAgent(tools: unknown): Promise<string> {
    const agent = randomUlid();
    await asTenant(c, A);
    await c.query(
      'INSERT INTO registry."user" (id, username) VALUES ($1, $2) ON CONFLICT DO NOTHING',
      [A, `gr-`],
    );
    await c.query(
      "INSERT INTO registry.agent (id, owner_id, status, active_definition_version) VALUES ($1, $2, 'active', 1)",
      [agent, A],
    );
    await c.query(
      'INSERT INTO registry.agent_definition (agent_id, version, spec) VALUES ($1, 1, $2)',
      [agent, JSON.stringify({ instructions: 'x', tools })],
    );
    return agent;
  }

  const grant = (agent: string, tool: string, actions: string[] | null): Promise<unknown> =>
    c.query(
      `INSERT INTO policy."grant" (agent_id, tool_id, mode, user_id, actions)
       VALUES ($1, $2, 'allow', $3, $4)`,
      [agent, tool, A, actions],
    );

  const actionsOf = async (agent: string): Promise<Record<string, string[] | null>> => {
    await asTenant(c, A);
    const r = await c.query<{ tool_id: string; actions: string[] | null }>(
      'SELECT tool_id, actions FROM policy."grant" WHERE agent_id = $1',
      [agent],
    );
    return Object.fromEntries(r.rows.map((x) => [x.tool_id, x.actions?.slice().sort() ?? null]));
  };

  it('adds the actions a later migration put on the allowlist, fills NULL, keeps the rest', async () => {
    await c.query('BEGIN');
    try {
      await lockMigrationDdl(c);
      // The state 0222_web_reach_tools leaves after 0222_grant_actions: the allowlist has
      // read_page and the new tools, the grants still carry the older lists (or NULL).
      const agent = await seedAgent([
        { tool_id: 'computer', version: 1, actions: ['exec', 'screenshot', 'read_page'] },
        { tool_id: 'resolve_link', version: 1, actions: ['resolve'] },
        { tool_id: 'linkedin_jobs', version: 1, actions: ['search', 'read'] },
        { tool_id: 'files', version: 1, actions: ['read', 'list'] },
      ]);
      await grant(agent, 'computer', ['exec', 'screenshot']);
      await grant(agent, 'resolve_link', null);
      await grant(agent, 'linkedin_jobs', null);
      await grant(agent, 'files', ['read', 'list']);
      await grant(agent, 'gone', null);
      await reapplyMigrationSql(c, MIGRATION);
      expect(await actionsOf(agent)).toEqual({
        computer: ['exec', 'read_page', 'screenshot'],
        resolve_link: ['resolve'],
        linkedin_jobs: ['read', 'search'],
        files: ['list', 'read'],
        gone: null,
      });
      // idempotent
      await reapplyMigrationSql(c, MIGRATION);
      expect((await actionsOf(agent)).computer).toEqual(['exec', 'read_page', 'screenshot']);
      const forced = await c.query(FORCED_SQL);
      expect(forced.rows.every((r: { forced: boolean }) => r.forced)).toBe(true);
    } finally {
      await c.query('ROLLBACK');
    }
  });

  it('removes an action that left the allowlist', async () => {
    await c.query('BEGIN');
    try {
      await lockMigrationDdl(c);
      const agent = await seedAgent([{ tool_id: 'files', version: 1, actions: ['read'] }]);
      await grant(agent, 'files', ['read', 'write']);
      await reapplyMigrationSql(c, MIGRATION);
      expect((await actionsOf(agent)).files).toEqual(['read']);
    } finally {
      await c.query('ROLLBACK');
    }
  });

  it('keeps a wildcard grant NULL and the deny/approve modes, and leaves an agent without an active definition alone', async () => {
    await c.query('BEGIN');
    try {
      await lockMigrationDdl(c);
      const agent = await seedAgent([
        { tool_id: 'files', version: 1, actions: ['read'] },
        { tool_id: 'computer', version: 1, actions: ['exec'] },
        { tool_id: 'rooms', version: 1, actions: ['post'] },
      ]);
      await c.query(
        `INSERT INTO policy."grant" (agent_id, tool_id, mode, user_id, actions)
         VALUES ($1, NULL, 'allow', $2, NULL)`,
        [agent, A],
      );
      await c.query(
        `INSERT INTO policy."grant" (agent_id, tool_id, mode, user_id, actions)
         VALUES ($1, 'computer', 'deny', $2, NULL), ($1, 'rooms', 'approve', $2, ARRAY['stale'])`,
        [agent, A],
      );
      await grant(agent, 'files', null);
      // An agent whose active_definition_version points at no definition row.
      const orphan = randomUlid();
      await c.query(
        "INSERT INTO registry.agent (id, owner_id, status, active_definition_version) VALUES ($1, $2, 'active', 7)",
        [orphan, A],
      );
      await c.query(
        'INSERT INTO registry.agent_definition (agent_id, version, spec) VALUES ($1, 1, $2)',
        [
          orphan,
          JSON.stringify({ instructions: 'x', tools: [{ tool_id: 'files', actions: ['read'] }] }),
        ],
      );
      await grant(orphan, 'files', null);
      await grant(orphan, 'computer', ['kept']);
      await reapplyMigrationSql(c, MIGRATION);

      const rows = await c.query<{
        tool_id: string | null;
        mode: string;
        actions: string[] | null;
      }>(
        'SELECT tool_id, mode, actions FROM policy."grant" WHERE agent_id = $1 ORDER BY tool_id NULLS FIRST',
        [agent],
      );
      expect(rows.rows).toEqual([
        { tool_id: null, mode: 'allow', actions: null },
        { tool_id: 'computer', mode: 'deny', actions: ['exec'] },
        { tool_id: 'files', mode: 'allow', actions: ['read'] },
        { tool_id: 'rooms', mode: 'approve', actions: ['post'] },
      ]);
      expect(await actionsOf(orphan)).toEqual({ files: null, computer: ['kept'] });
    } finally {
      await c.query('ROLLBACK');
    }
  });

  it('builds the list from string entries only: no NULL element from a non-string entry', async () => {
    await c.query('BEGIN');
    try {
      await lockMigrationDdl(c);
      const agent = await seedAgent([
        { tool_id: 'files', version: 1, actions: ['read', null, 3, { a: 1 }, ['x'], true, 'list'] },
        { tool_id: 'rooms', version: 1, actions: [null] },
        { tool_id: 'plan', version: 1, actions: 'read' },
        { tool_id: 'memory', version: 1 },
      ]);
      await grant(agent, 'files', ['read', 'list']);
      await grant(agent, 'rooms', null);
      await grant(agent, 'plan', null);
      await grant(agent, 'memory', ['stale']);
      await reapplyMigrationSql(c, MIGRATION);
      expect(await actionsOf(agent)).toEqual({
        files: ['list', 'read'],
        rooms: [],
        plan: [],
        memory: [],
      });
      const nulls = await c.query(
        'SELECT 1 FROM policy."grant" WHERE agent_id = $1 AND array_position(actions, NULL) IS NOT NULL',
        [agent],
      );
      expect(nulls.rowCount).toBe(0);
    } finally {
      await c.query('ROLLBACK');
    }
  });
});
