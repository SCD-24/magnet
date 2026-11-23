import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DEFAULT_AGENT_TOOLS } from '@magnet/api-contract';
import { GrantMode } from '@magnet/guard-proto';
import pg from 'pg';
import { archiveAgentTx } from './agents.js';
import { createPrincipalsHandlers } from './principals.js';
import { syncFirstPartyGrants } from './first-party-grants.js';
import { purgeAgentTx } from './purge.js';
import {
  FILES,
  OTHER,
  ROUTINES,
  WEB_FETCH,
  WEB_SEARCH,
  grantHelpers,
  unique,
} from './first-party-grants-db-harness.js';

const hasDb = Boolean(process.env.DATABASE_URL);
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });

describe.skipIf(!hasDb)('first-party grant sync (requires DATABASE_URL)', () => {
  const user = unique();
  const other = unique();
  const { run, create, grants, setTools } = grantHelpers(pool, user);

  beforeAll(async () => {
    for (const u of [user, other]) {
      await run(u, (c) =>
        c.query('INSERT INTO registry."user" (id, username) VALUES ($1, $2)', [u, u]),
      );
    }
  });

  afterAll(async () => {
    await pool.end();
  });

  describe('default files.delete always-ask rule', () => {
    const DEFAULT_CONDITIONS = { tool_ref: 'files@*:delete' };
    const ROUTINES_CONDITIONS = { tool_ref: 'routines@*:delete' };
    const COMPUTER_CONDITIONS = { tool_ref: 'computer@*:start_program' };
    interface RuleRow {
      scope: string;
      scope_ref: string;
      conditions: unknown;
      mode: string;
      always_ask: boolean;
      created_from_approval_id: string | null;
      expires_at: Date | null;
    }
    const rules = async (agentId: string): Promise<RuleRow[]> =>
      (
        await run(user, (c) =>
          c.query<RuleRow>(
            `SELECT scope, scope_ref, conditions, mode, always_ask, created_from_approval_id, expires_at
               FROM policy.policy_rule WHERE scope_ref = $1`,
            [agentId],
          ),
        )
      ).rows;
    const insertRule = (
      c: pg.PoolClient,
      agentId: string,
      over: {
        mode?: string;
        alwaysAsk?: boolean;
        conditions?: object;
        scope?: string;
        owner?: string;
      } = {},
    ): Promise<unknown> =>
      c.query(
        `INSERT INTO policy.policy_rule (id, user_id, scope, scope_ref, conditions, mode, always_ask)
         VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7)`,
        [
          unique(),
          over.owner ?? user,
          over.scope ?? 'agent',
          agentId,
          JSON.stringify(over.conditions ?? DEFAULT_CONDITIONS),
          over.mode ?? 'ask',
          over.alwaysAsk ?? true,
        ],
      );
    const asRegistryService = async <T>(fn: (c: pg.PoolClient) => Promise<T>): Promise<T> => {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query("SELECT set_config('app.user_id', $1, true)", [user]);
        await client.query('SET LOCAL ROLE registry_service');
        return await fn(client);
      } finally {
        await client.query('ROLLBACK');
        client.release();
      }
    };

    it('is created with a default agent and ListGrants returns an allow grant per default tool', async () => {
      const id = await create(DEFAULT_AGENT_TOOLS.map((t) => ({ ...t, actions: [...t.actions] })));
      const found = await rules(id);
      expect(found).toHaveLength(3);
      expect(found.map((r) => r.conditions)).toEqual(
        expect.arrayContaining([DEFAULT_CONDITIONS, ROUTINES_CONDITIONS, COMPUTER_CONDITIONS]),
      );
      expect(found.every((r) => r.mode === 'ask' && r.always_ask)).toBe(true);
      const list = await createPrincipalsHandlers(pool).listGrants({ userId: user, agentId: id });
      const granted = (list.grants ?? []).map((g) => `${g.toolId}:${g.mode}`).sort();
      expect(granted).toEqual(
        DEFAULT_AGENT_TOOLS.map((t) => `${t.tool_id}:${GrantMode.ALLOW}`).sort(),
      );
      await setTools(id, [WEB_FETCH, WEB_SEARCH], 1);
      const after = await createPrincipalsHandlers(pool).listGrants({ userId: user, agentId: id });
      expect((after.grants ?? []).map((g) => g.toolId).sort()).toEqual(['web_fetch', 'web_search']);
    });

    it('has no rule for an agent without files', async () => {
      expect(await rules(await create([WEB_FETCH]))).toEqual([]);
    });

    it('is removed with the files and routines grants and re-created once with them', async () => {
      const id = await create([WEB_FETCH, FILES, ROUTINES]);
      expect(await rules(id)).toHaveLength(2);
      await setTools(id, [WEB_FETCH], 1);
      expect(await rules(id)).toEqual([]);
      await setTools(id, [WEB_FETCH, FILES, ROUTINES], 2);
      expect(await rules(id)).toHaveLength(2);
    });

    it('does not resurrect a rule the user removed while files stays granted', async () => {
      const id = await create([FILES]);
      await run(user, (c) => c.query('DELETE FROM policy.policy_rule WHERE scope_ref = $1', [id]));
      await setTools(id, [FILES, WEB_FETCH], 1);
      expect(await grants(id)).toEqual(['files', 'web_fetch']);
      expect(await rules(id)).toEqual([]);
    });

    it('is created once when two syncs run concurrently', async () => {
      const id = await create([FILES]);
      await run(user, (c) => c.query('DELETE FROM policy."grant" WHERE agent_id = $1', [id]));
      await run(user, (c) => c.query('DELETE FROM policy.policy_rule WHERE scope_ref = $1', [id]));
      await Promise.all([
        run(user, (c) => syncFirstPartyGrants(c, id, user, 1, null)),
        run(user, (c) => syncFirstPartyGrants(c, id, user, 1, null)),
      ]);
      expect(await rules(id)).toHaveLength(1);
    });

    it('is deleted on purge, and only for the purged agent', async () => {
      const keep = await create([FILES]);
      const gone = await create([FILES, ROUTINES]);
      await run(user, (c) =>
        archiveAgentTx(c, { userId: user, agentId: gone, expectedVersion: 1 }),
      );
      await run(user, (c) => purgeAgentTx(c, { userId: user, agentId: gone, eventId: unique() }));
      expect(await rules(gone)).toEqual([]);
      expect(await rules(keep)).toHaveLength(1);
    });

    it('lets registry_service insert and delete only the exact default rule', async () => {
      const id = await create([OTHER]);
      await asRegistryService(async (c) => {
        await insertRule(c, id);
        await c.query('SAVEPOINT s');
        await expect(insertRule(c, id)).rejects.toMatchObject({ code: '23505' });
        await c.query('ROLLBACK TO s');
        const refused: Parameters<typeof insertRule>[2][] = [
          { mode: 'allow' },
          { alwaysAsk: false },
          { conditions: { tool_ref: 'files@*:write' } },
          { scope: 'user' },
          { owner: other },
        ];
        for (const over of refused) {
          await expect(insertRule(c, id, over), JSON.stringify(over)).rejects.toMatchObject({
            code: '42501',
          });
          await c.query('ROLLBACK TO s');
        }
        await expect(
          c.query('UPDATE policy.policy_rule SET mode = $1', ['allow']),
        ).rejects.toMatchObject({ code: '42501' });
        await c.query('ROLLBACK TO s');
        const del = await c.query('DELETE FROM policy.policy_rule WHERE scope_ref = $1', [id]);
        expect(del.rowCount).toBe(1);
      });
      expect(await rules(id)).toEqual([]);
    });

    it('does not let registry_service delete a rule of another shape', async () => {
      const id = await create([OTHER]);
      await run(user, (c) => insertRule(c, id, { mode: 'allow', alwaysAsk: false }));
      await asRegistryService(async (c) => {
        const del = await c.query('DELETE FROM policy.policy_rule WHERE scope_ref = $1', [id]);
        expect(del.rowCount).toBe(0);
      });
      expect(await rules(id)).toHaveLength(1);
    });
  });
});
