import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { activate } from './definition-store.js';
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

/** A rename map as a future seed change would add it: `files:readfile` became `read`, `files:peek` was removed. */
const RENAMES = {
  files: {
    readfile: { to: 'read', risk: 'read' as const },
    peek: { to: null, risk: 'read' as const },
  },
};
const STALE_FILES = { tool_id: 'files', version: 1, actions: ['readfile', 'peek', 'write'] };

// #835: stored definitions are immutable, so a spec written before a seed rename keeps the old
// action name. The sync check of #830 must not make such a version undeployable.
describe.skipIf(!hasDb)(
  'stored spec with a renamed first-party action (requires DATABASE_URL)',
  () => {
    const user = unique();
    const { run, create } = grantHelpers(pool, user);
    const filesActions = async (agentId: string): Promise<string[] | null> =>
      (
        await run(user, (c) =>
          c.query<{ actions: string[] | null }>(
            `SELECT actions FROM policy."grant" WHERE agent_id = $1 AND tool_id = 'files'`,
            [agentId],
          ),
        )
      ).rows[0]?.actions ?? null;
    /** Stores a version holding the stale action the way an older release did, bypassing the registry's checks. */
    const storeStaleVersion = async (agentId: string, version: number): Promise<void> => {
      const spec = JSON.stringify(specWith([WEB_FETCH, STALE_FILES]));
      await run(user, (c) =>
        c.query(
          `INSERT INTO registry.agent_definition (agent_id, version, spec, created_at, created_by, risky)
         VALUES ($1, $2, $3, now(), $4, false)`,
          [agentId, version, spec, user],
        ),
      );
    };

    beforeAll(async () => {
      await run(user, (c) =>
        c.query('INSERT INTO registry."user" (id, username) VALUES ($1, $2)', [user, user]),
      );
    });

    afterAll(async () => {
      await pool.end();
    });

    it('still fails for a stale action when no rename is known (the #830 check holds)', async () => {
      const id = await create([WEB_FETCH, FILES]);
      await storeStaleVersion(id, 2);
      await expect(run(user, (c) => syncFirstPartyGrants(c, id, user, 2, 1))).rejects.toThrow(
        /first_party_action_mismatch.*files:readfile.*files:peek/,
      );
    });

    it('syncs the stored spec under the new action name and drops a removed action', async () => {
      const id = await create([WEB_FETCH, FILES]);
      await storeStaleVersion(id, 2);
      await run(user, (c) => syncFirstPartyGrants(c, id, user, 2, 1, RENAMES));
      expect((await filesActions(id))?.slice().sort()).toEqual(['read', 'write']);
    });

    it('activates (deploy and rollback) a version that holds the stale action', async () => {
      const id = await create([WEB_FETCH, FILES]);
      await storeStaleVersion(id, 2);
      const dep = { agentId: id, ownerId: user, userId: user, version: 2 };
      await run(user, (c) => activate(c, dep, 'deploy', 1, 'passed', RENAMES));
      expect((await filesActions(id))?.slice().sort()).toEqual(['read', 'write']);
      await run(user, (c) => activate(c, { ...dep, version: 1 }, 'rollback', 2, 'passed', RENAMES));
      expect((await filesActions(id))?.slice().sort()).toEqual(['delete', 'list', 'read', 'write']);
      await run(user, (c) => activate(c, dep, 'rollback', 1, 'passed', RENAMES));
      expect((await filesActions(id))?.slice().sort()).toEqual(['read', 'write']);
    });

    it('leaves the stored spec as it was written', async () => {
      const id = await create([WEB_FETCH, FILES]);
      await storeStaleVersion(id, 2);
      await run(user, (c) => syncFirstPartyGrants(c, id, user, 2, 1, RENAMES));
      const spec = (
        await run(user, (c) =>
          c.query<{ spec: { tools: { actions: string[] }[] } }>(
            'SELECT spec FROM registry.agent_definition WHERE agent_id = $1 AND version = 2',
            [id],
          ),
        )
      ).rows[0]?.spec;
      expect(spec?.tools[1]?.actions).toEqual(['readfile', 'peek', 'write']);
    });
  },
);
