import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { syncFirstPartyGrants } from './first-party-grants.js';
import {
  FILES,
  WEB_FETCH,
  grantHelpers,
  specWith,
  unique,
} from './first-party-grants-db-harness.js';

const hasDb = Boolean(process.env.DATABASE_URL);
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });

const check = (file: string): string =>
  readFileSync(new URL(`../../../db/checks/${file}`, import.meta.url), 'utf8');
const STORED_ACTIONS = check('stored-first-party-actions.sql');
const NULL_GRANTS = check('null-grant-actions.sql');

/** Every action of `files` was removed from the seeds (#841): the map says so for both old names. */
const REMOVED_ALL = {
  files: {
    readfile: { to: null, risk: 'read' as const },
    peek: { to: null, risk: 'read' as const },
  },
};

/**
 * #841: the audit queries of db/checks and the sync of a tool whose every action was removed.
 * The queries are meant for a role that bypasses row-level security; here they run as the owner
 * of the agents under test, so they see that user's rows (and the shared first-party tool
 * versions) only. That is enough to check the SQL itself, not what a real database holds.
 */
describe.skipIf(!hasDb)(
  'first-party action audit and removed actions (requires DATABASE_URL)',
  () => {
    const user = unique();
    const { run, create } = grantHelpers(pool, user);
    const grantActions = async (agentId: string): Promise<(string[] | null)[]> =>
      (
        await run(user, (c) =>
          c.query<{ actions: string[] | null }>(
            `SELECT actions FROM policy."grant" WHERE agent_id = $1 AND tool_id = 'files'`,
            [agentId],
          ),
        )
      ).rows.map((r) => r.actions);
    /** Stores a version the way an older release did, bypassing the registry's checks. */
    const storeVersion = async (
      agentId: string,
      version: number,
      tools: object[],
    ): Promise<void> => {
      await run(user, (c) =>
        c.query(
          `INSERT INTO registry.agent_definition (agent_id, version, spec, created_at, created_by, risky)
         VALUES ($1, $2, $3, now(), $4, false)`,
          [agentId, version, JSON.stringify(specWith(tools)), user],
        ),
      );
    };
    const audit = async (agentId: string): Promise<Record<string, unknown>[]> =>
      (await run(user, (c) => c.query(STORED_ACTIONS))).rows.filter(
        (r) => r['agent_id'] === agentId,
      );

    beforeAll(async () => {
      await run(user, (c) =>
        c.query('INSERT INTO registry."user" (id, username) VALUES ($1, $2)', [user, user]),
      );
    });

    afterAll(async () => {
      await pool.end();
    });

    it('every action of a tool removed: the grant stays and its actions are {} not NULL', async () => {
      const id = await create([WEB_FETCH, FILES]);
      await storeVersion(id, 2, [
        WEB_FETCH,
        { tool_id: 'files', version: 1, actions: ['readfile', 'peek'] },
      ]);
      await run(user, (c) => syncFirstPartyGrants(c, id, user, 2, 1, REMOVED_ALL));
      const rows = await grantActions(id);
      expect(rows).toHaveLength(1);
      expect(rows[0]).not.toBeNull();
      expect(rows[0]).toEqual([]);
      const text = await run(user, (c) =>
        c.query<{ literal: string }>(
          `SELECT actions::text AS literal FROM policy."grant" WHERE agent_id = $1 AND tool_id = 'files'`,
          [id],
        ),
      );
      expect(text.rows[0]?.literal).toBe('{}');
      // The other tool is untouched, and the NULL-actions check does not list the empty grant.
      const nulls = await run(user, (c) => c.query<{ tool_id: string }>(NULL_GRANTS));
      expect(nulls.rows.map((r) => r.tool_id)).not.toContain('files');
    });

    it('the stored-actions audit lists a stale version, active or not, and nothing for a clean agent', async () => {
      const clean = await create([WEB_FETCH, FILES]);
      const stale = await create([WEB_FETCH, FILES]);
      await storeVersion(stale, 2, [
        WEB_FETCH,
        { tool_id: 'files', version: 1, actions: ['read', 'readfile'] },
      ]);
      await storeVersion(stale, 3, [
        WEB_FETCH,
        { tool_id: 'files', version: 1, actions: ['peek'] },
      ]);
      expect(await audit(clean)).toEqual([]);
      // Version 1 is active and clean; versions 2 and 3 are stale and not active.
      expect(await audit(stale)).toEqual([
        {
          agent_id: stale,
          version: 2,
          active: false,
          tool_id: 'files',
          unknown_action: 'readfile',
        },
        { agent_id: stale, version: 3, active: false, tool_id: 'files', unknown_action: 'peek' },
      ]);
      await run(user, (c) =>
        c.query('UPDATE registry.agent SET active_definition_version = 2 WHERE id = $1', [stale]),
      );
      expect((await audit(stale)).map((r) => [r['version'], r['active']])).toEqual([
        [2, true],
        [3, false],
      ]);
    });

    it('the stored-actions audit ignores a tool that is not first-party and a malformed spec', async () => {
      const id = await create([WEB_FETCH, FILES]);
      await storeVersion(id, 2, [
        { tool_id: 'custom-tool', version: 1, actions: ['whatever'] },
        { tool_id: 'files', version: 1, actions: 'read' },
        { tool_id: 'files', version: 1 },
      ]);
      expect(await audit(id)).toEqual([]);
    });

    it('the NULL-actions check lists a non-deny grant with NULL actions, per tool', async () => {
      const id = await create([WEB_FETCH, FILES]);
      expect(
        (await run(user, (c) => c.query<{ tool_id: string }>(NULL_GRANTS))).rows.map(
          (r) => r.tool_id,
        ),
      ).not.toContain('files');
      await run(user, (c) =>
        c.query(
          `UPDATE policy."grant" SET actions = NULL WHERE agent_id = $1 AND tool_id = 'files'`,
          [id],
        ),
      );
      const rows = (
        await run(user, (c) => c.query<{ tool_id: string; grants: string }>(NULL_GRANTS))
      ).rows;
      expect(rows).toEqual([{ tool_id: 'files', grants: '1' }]);
      await run(user, (c) =>
        c.query(
          `UPDATE policy."grant" SET mode = 'deny' WHERE agent_id = $1 AND tool_id = 'files'`,
          [id],
        ),
      );
      expect((await run(user, (c) => c.query(NULL_GRANTS))).rows).toEqual([]);
    });
  },
);
