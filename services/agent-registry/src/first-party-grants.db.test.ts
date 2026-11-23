import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DEFAULT_AGENT_TOOLS } from '@magnet/api-contract';
import { withUserContext } from '@magnet/db';
import { GrantMode } from '@magnet/guard-proto';
import pg from 'pg';
import { archiveAgentTx, createAgentTx } from './agents.js';
import { createPrincipalsHandlers } from './principals.js';
import { setAgentToolsTx } from './agent-tools.js';
import { rollbackDeploymentTx } from './definitions.js';
import { syncFirstPartyGrants } from './first-party-grants.js';
import { purgeAgentTx } from './purge.js';

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const TAIL_LEN = 25;
const SUFFIX_LEN = 10;
const unique = (): string =>
  '0' + Array.from({ length: TAIL_LEN }, () => CROCKFORD[Math.floor(Math.random() * 32)]).join('');
const handleName = (): string => `@t${unique().slice(-SUFFIX_LEN).toLowerCase()}`;
const bytes = (v: unknown): Uint8Array => new TextEncoder().encode(JSON.stringify(v));

const WEB_FETCH = { tool_id: 'web_fetch', version: 1, actions: ['fetch'] };
const WEB_SEARCH = { tool_id: 'web_search', version: 1, actions: ['search'] };
const FILES = { tool_id: 'files', version: 1, actions: ['read', 'write', 'list', 'delete'] };
const ROUTINES = { tool_id: 'routines', version: 1, actions: ['delete'] };
const COMPUTER = { tool_id: 'computer', version: 1, actions: ['exec'] };
const OTHER = { tool_id: 'custom-tool', version: 1, actions: ['go'] };
const toPut = (t: { tool_id: string; version: number; actions: string[] }): object => ({
  toolId: t.tool_id,
  version: t.version,
  actions: t.actions,
});
const specWith = (tools: object[]): object => ({
  name: 'a',
  instructions: 'x',
  model: { provider: 'anthropic', id: 'm1' },
  tools,
});

const hasDb = Boolean(process.env.DATABASE_URL);
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });

describe.skipIf(!hasDb)('first-party grant sync (requires DATABASE_URL)', () => {
  const user = unique();
  const other = unique();
  const run = <T>(u: string, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> =>
    withUserContext(pool, u, fn);
  const create = async (tools: object[], u = user): Promise<string> =>
    (
      await run(u, (c) =>
        createAgentTx(c, { userId: u, handle: handleName(), specJson: bytes(specWith(tools)) }),
      )
    ).id;
  const grants = async (agentId: string, u = user): Promise<string[]> =>
    (
      await run(u, (c) =>
        c.query<{ tool_id: string }>(
          'SELECT tool_id FROM policy."grant" WHERE agent_id = $1 ORDER BY tool_id',
          [agentId],
        ),
      )
    ).rows.map((r) => r.tool_id);
  const setTools = (agentId: string, tools: object[], expectedVersion: number): Promise<unknown> =>
    run(user, (c) =>
      setAgentToolsTx(c, {
        userId: user,
        agentId,
        tools: tools.map((t) => toPut(t as never)),
        expectedVersion,
        acknowledge: true,
      }),
    );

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

  it('grants the first-party tools an agent is created with, and nothing else', async () => {
    const id = await create([WEB_FETCH, FILES, OTHER]);
    expect(await grants(id)).toEqual(['files', 'web_fetch']);
    const mode = await run(user, (c) =>
      c.query<{ mode: string }>('SELECT DISTINCT mode FROM policy."grant" WHERE agent_id = $1', [
        id,
      ]),
    );
    expect(mode.rows).toEqual([{ mode: 'allow' }]);
  });

  it('writes the allowlist actions on each grant and keeps them in sync with the definition', async () => {
    const actionsOf = async (agentId: string): Promise<Record<string, string[] | null>> =>
      Object.fromEntries(
        (
          await run(user, (c) =>
            c.query<{ tool_id: string; actions: string[] | null }>(
              'SELECT tool_id, actions FROM policy."grant" WHERE agent_id = $1',
              [agentId],
            ),
          )
        ).rows.map((r) => [r.tool_id, r.actions?.slice().sort() ?? null]),
      );
    const id = await create([WEB_FETCH, FILES]);
    expect(await actionsOf(id)).toEqual({
      web_fetch: ['fetch'],
      files: ['delete', 'list', 'read', 'write'],
    });
    await setTools(id, [WEB_FETCH, { ...FILES, actions: ['read'] }], 1);
    expect(await actionsOf(id)).toEqual({ web_fetch: ['fetch'], files: ['read'] });
    await setTools(id, [WEB_FETCH, { ...FILES, actions: ['read', 'list'] }], 2);
    expect((await actionsOf(id)).files).toEqual(['list', 'read']);
    const principals = createPrincipalsHandlers(pool);
    const listed = ((await principals.listGrants({ userId: user, agentId: id })).grants ?? []) as {
      toolId: string;
      hasActions: boolean;
      actions: string[];
    }[];
    expect(listed.map((g) => [g.toolId, g.hasActions, [...g.actions].sort()]).sort()).toEqual([
      ['files', true, ['list', 'read']],
      ['web_fetch', true, ['fetch']],
    ]);
  });

  it('creates no grant for an agent without first-party tools', async () => {
    expect(await grants(await create([OTHER]))).toEqual([]);
  });

  it('adds and removes grants with the allowlist and leaves other grants alone', async () => {
    const id = await create([WEB_FETCH, WEB_SEARCH, FILES, OTHER]);
    await run(user, (c) =>
      c.query(
        `INSERT INTO policy."grant" (agent_id, tool_id, mode, user_id) VALUES ($1, 'custom-tool', 'approve', $2)`,
        [id, user],
      ),
    );
    await setTools(id, [WEB_FETCH, FILES, OTHER], 1);
    expect(await grants(id)).toEqual(['custom-tool', 'files', 'web_fetch']);
    await setTools(id, [WEB_FETCH, WEB_SEARCH, FILES, OTHER], 2);
    expect(await grants(id)).toEqual(['custom-tool', 'files', 'web_fetch', 'web_search']);
    await setTools(id, [], 3);
    expect(await grants(id)).toEqual(['custom-tool']);
  });

  it('adds and removes the computer grant with the allowlist', async () => {
    const id = await create([WEB_FETCH, FILES]);
    await setTools(id, [WEB_FETCH, FILES, COMPUTER], 1);
    expect(await grants(id)).toEqual(['computer', 'files', 'web_fetch']);
    await setTools(id, [WEB_FETCH, FILES], 2);
    expect(await grants(id)).toEqual(['files', 'web_fetch']);
    await setTools(id, [WEB_FETCH, FILES, COMPUTER], 3);
    expect(await grants(id)).toEqual(['computer', 'files', 'web_fetch']);
  });

  it('keeps an existing first-party grant as it is and does not duplicate it', async () => {
    const id = await create([WEB_FETCH]);
    await run(user, (c) =>
      c.query(`UPDATE policy."grant" SET mode = 'approve' WHERE agent_id = $1`, [id]),
    );
    await setTools(id, [WEB_FETCH, WEB_SEARCH], 1);
    const rows = await run(user, (c) =>
      c.query<{ tool_id: string; mode: string }>(
        'SELECT tool_id, mode FROM policy."grant" WHERE agent_id = $1 ORDER BY tool_id',
        [id],
      ),
    );
    expect(rows.rows).toEqual([
      { tool_id: 'web_fetch', mode: 'approve' },
      { tool_id: 'web_search', mode: 'allow' },
    ]);
  });

  it('creates one grant per tool when two syncs run concurrently', async () => {
    const id = await create([WEB_FETCH, FILES]);
    await run(user, (c) => c.query('DELETE FROM policy."grant" WHERE agent_id = $1', [id]));
    expect(await grants(id)).toEqual([]);
    await Promise.all([
      run(user, (c) => syncFirstPartyGrants(c, id, user, 1, null)),
      run(user, (c) => syncFirstPartyGrants(c, id, user, 1, null)),
    ]);
    expect(await grants(id)).toEqual(['files', 'web_fetch']);
  });

  // #804: the sync inserts a grant (actions NULL, a legacy all-actions grant) and fills the list in
  // a second statement. That is safe only while both run in the caller's one transaction.
  it('never shows another connection a grant without its action list, and a failed sync leaves none', async () => {
    const nullActions = async (agentId: string): Promise<number> =>
      Number(
        (
          await run(user, (c) =>
            c.query<{ n: string }>(
              'SELECT count(*) AS n FROM policy."grant" WHERE agent_id = $1 AND actions IS NULL',
              [agentId],
            ),
          )
        ).rows[0]?.n,
      );
    const id = await create([WEB_FETCH, FILES]);
    const clear = (): Promise<unknown> =>
      run(user, (c) => c.query('DELETE FROM policy."grant" WHERE agent_id = $1', [id]));
    await clear();

    // While the sync's transaction is open and after its statements ran, another connection
    // sees no grant at all, so a decision never meets the NULL list.
    let seenMidSync: string[] | undefined;
    await run(user, async (c) => {
      await syncFirstPartyGrants(c, id, user, 1, null);
      seenMidSync = await grants(id);
    });
    expect(seenMidSync).toEqual([]);
    expect(await grants(id)).toEqual(['files', 'web_fetch']);
    expect(await nullActions(id)).toBe(0);

    // A sync that fails after its statements rolls the grants back with them.
    await clear();
    await expect(
      run(user, async (c) => {
        await syncFirstPartyGrants(c, id, user, 1, null);
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    expect(await grants(id)).toEqual([]);
    expect(await nullActions(id)).toBe(0);
  });

  it('leaves one grant per tool when the same allowlist is synced again', async () => {
    const id = await create([WEB_FETCH, FILES]);
    await run(user, (c) => syncFirstPartyGrants(c, id, user, 1, null));
    expect(await grants(id)).toEqual(['files', 'web_fetch']);
  });

  it('rejects a duplicate first-party grant outside the sync', async () => {
    const id = await create([WEB_FETCH]);
    await expect(
      run(user, (c) =>
        c.query(
          `INSERT INTO policy."grant" (agent_id, tool_id, mode, user_id) VALUES ($1, 'web_fetch', 'allow', $2)`,
          [id, user],
        ),
      ),
    ).rejects.toMatchObject({ code: '23505' });
    expect(await grants(id)).toEqual(['web_fetch']);
  });

  it('follows the active definition on rollback', async () => {
    const id = await create([WEB_FETCH, FILES]);
    await setTools(id, [WEB_FETCH], 1);
    expect(await grants(id)).toEqual(['web_fetch']);
    await run(user, (c) => rollbackDeploymentTx(c, { userId: user, agentId: id }));
    expect(await grants(id)).toEqual(['files', 'web_fetch']);
  });

  it('leaves an existing agent without grants unchanged until its tools change', async () => {
    const id = await create([OTHER]);
    expect(await grants(id)).toEqual([]);
    await setTools(id, [OTHER], 1);
    expect(await grants(id)).toEqual([]);
  });

  it('deletes the grants with the agent on purge', async () => {
    await create([OTHER]);
    const id = await create([WEB_FETCH, WEB_SEARCH]);
    expect(await grants(id)).toHaveLength(2);
    await run(user, (c) => archiveAgentTx(c, { userId: user, agentId: id, expectedVersion: 1 }));
    await run(user, (c) => purgeAgentTx(c, { userId: user, agentId: id, eventId: unique() }));
    expect(await grants(id)).toEqual([]);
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

  it('is tenant scoped for the registry_service role', async () => {
    const id = await create([WEB_FETCH]);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query("SELECT set_config('app.user_id', $1, true)", [other]);
      await client.query('SET LOCAL ROLE registry_service');
      const seen = await client.query('SELECT 1 FROM policy."grant" WHERE agent_id = $1', [id]);
      expect(seen.rows).toHaveLength(0);
      const del = await client.query('DELETE FROM policy."grant" WHERE agent_id = $1', [id]);
      expect(del.rowCount).toBe(0);
      await client.query('SAVEPOINT s');
      await expect(
        client.query(
          `INSERT INTO policy."grant" (agent_id, tool_id, mode, user_id) VALUES ($1, 'files', 'allow', $2)`,
          [id, user],
        ),
      ).rejects.toMatchObject({ code: '42501' });
      await client.query('ROLLBACK TO s');
      await expect(
        client.query(
          `INSERT INTO policy."grant" (agent_id, tool_id, mode, user_id) VALUES ($1, 'custom-tool', 'allow', $2)`,
          [id, other],
        ),
      ).rejects.toMatchObject({ code: '42501' });
      await client.query('ROLLBACK TO s');
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
    expect(await grants(id)).toEqual(['web_fetch']);
  });
});
