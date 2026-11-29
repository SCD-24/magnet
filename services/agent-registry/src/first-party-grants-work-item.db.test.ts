import { FIRST_PARTY_TOOL_SEEDS } from '@magnet/api-contract';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FILES, WEB_FETCH, grantHelpers, unique } from './first-party-grants-db-harness.js';

const hasDb = Boolean(process.env.DATABASE_URL);
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });

/** Every action of the work_item tool, as the seed names them. */
const WORK_ITEM_ACTIONS = Object.keys(
  FIRST_PARTY_TOOL_SEEDS.find((s) => s.id === 'work_item')?.riskClasses ?? {},
);
const WORK_ITEM = { tool_id: 'work_item', version: 1, actions: WORK_ITEM_ACTIONS };

/**
 * The grant path of ADR 0003 WP5: the work_item tool is granted by hand, agent by agent, through
 * the same allowlist sync every first-party tool uses. These tests pin what that sync writes.
 */
describe.skipIf(!hasDb)('work_item grant sync (requires DATABASE_URL)', () => {
  const user = unique();
  const { run, create, grants, setTools } = grantHelpers(pool, user);

  beforeAll(async () => {
    await run(user, (c) =>
      c.query('INSERT INTO registry."user" (id, username) VALUES ($1, $2)', [user, user]),
    );
  });

  afterAll(async () => {
    await pool.end();
  });

  const grantRows = (agentId: string) =>
    run(user, (c) =>
      c.query<{ tool_id: string; mode: string; actions: string[] | null }>(
        `SELECT tool_id, mode, actions FROM policy."grant" WHERE agent_id = $1 AND tool_id = 'work_item'`,
        [agentId],
      ),
    );
  const askRules = async (agentId: string) =>
    (
      await run(user, (c) =>
        c.query(
          `SELECT 1 FROM policy.policy_rule WHERE scope = 'agent' AND scope_ref = $1 AND conditions::text LIKE '%work_item%'`,
          [agentId],
        ),
      )
    ).rowCount;

  it('names all seven actions in the seed', () => {
    expect([...WORK_ITEM_ACTIONS].sort()).toEqual(
      ['create', 'fact', 'handoff', 'list', 'show', 'state', 'update'].sort(),
    );
  });

  it('gives an agent no work_item grant until its allowlist names the tool', async () => {
    const id = await create([WEB_FETCH, FILES]);
    expect(await grants(id)).toEqual(['files', 'web_fetch']);
    expect((await grantRows(id)).rows).toEqual([]);
  });

  it('writes an allow grant with exactly the listed actions and no always-ask rule', async () => {
    const id = await create([WEB_FETCH]);
    await setTools(id, [WEB_FETCH, WORK_ITEM], 1);
    const rows = (await grantRows(id)).rows;
    expect(rows).toHaveLength(1);
    expect(rows[0]?.mode).toBe('allow');
    expect([...(rows[0]?.actions ?? [])].sort()).toEqual([...WORK_ITEM_ACTIONS].sort());
    expect(await askRules(id)).toBe(0);
  });

  it('grants a read-only subset when the allowlist lists only those actions', async () => {
    const id = await create([WEB_FETCH]);
    await setTools(id, [WEB_FETCH, { ...WORK_ITEM, actions: ['show', 'list'] }], 1);
    expect([...((await grantRows(id)).rows[0]?.actions ?? [])].sort()).toEqual(['list', 'show']);
  });

  it('grants one agent and no other', async () => {
    const granted = await create([WEB_FETCH]);
    const other = await create([WEB_FETCH]);
    await setTools(granted, [WEB_FETCH, WORK_ITEM], 1);
    expect((await grantRows(granted)).rows).toHaveLength(1);
    expect((await grantRows(other)).rows).toEqual([]);
  });

  it('removes the grant when the allowlist drops the tool, and re-adds it on request', async () => {
    const id = await create([WEB_FETCH]);
    await setTools(id, [WEB_FETCH, WORK_ITEM], 1);
    await setTools(id, [WEB_FETCH], 2);
    expect((await grantRows(id)).rows).toEqual([]);
    await setTools(id, [WEB_FETCH, WORK_ITEM], 3);
    expect((await grantRows(id)).rows).toHaveLength(1);
  });

  it('refuses an allowlist that names an action work_item does not have', async () => {
    const id = await create([WEB_FETCH]);
    await expect(
      setTools(id, [WEB_FETCH, { ...WORK_ITEM, actions: ['show', 'delete'] }], 1),
    ).rejects.toThrow(/first_party_action_mismatch/);
    expect((await grantRows(id)).rows).toEqual([]);
  });
});
