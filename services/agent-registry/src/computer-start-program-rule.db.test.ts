import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { withUserContext } from '@magnet/db';
import pg from 'pg';
import { archiveAgentTx, createAgentTx } from './agents.js';
import { purgeAgentTx } from './purge.js';
import { asRegistry, handleName, unique } from './test-support.js';

const START_PROGRAM_RULE = { tool_ref: 'computer@*:start_program' };
const COMPUTER = { tool_id: 'computer', version: 1, actions: ['exec', 'start_program'] };
const bytes = (v: unknown): Uint8Array => new TextEncoder().encode(JSON.stringify(v));

const hasDb = Boolean(process.env.DATABASE_URL);
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });

describe.skipIf(!hasDb)('default computer start_program rule (requires DATABASE_URL)', () => {
  const user = unique();
  const run = <T>(fn: (c: pg.PoolClient) => Promise<T>): Promise<T> =>
    withUserContext(pool, user, fn);
  const create = async (): Promise<string> =>
    (
      await asRegistry(pool, user, (c) =>
        createAgentTx(c, {
          userId: user,
          handle: handleName(),
          specJson: bytes({
            name: 'a',
            instructions: 'x',
            model: { provider: 'anthropic', id: 'm1' },
            tools: [COMPUTER],
          }),
        }),
      )
    ).id;
  const conditionsOf = async (agentId: string): Promise<unknown[]> =>
    (
      await run((c) =>
        c.query<{ conditions: unknown }>(
          'SELECT conditions FROM policy.policy_rule WHERE scope_ref = $1',
          [agentId],
        ),
      )
    ).rows.map((r) => r.conditions);
  const insert = (c: pg.PoolClient, agentId: string, conditions: object): Promise<unknown> =>
    c.query(
      `INSERT INTO policy.policy_rule (id, user_id, scope, scope_ref, conditions, mode, always_ask)
       VALUES ($1, $2, 'agent', $3, $4::jsonb, 'ask', true)`,
      [unique(), user, agentId, JSON.stringify(conditions)],
    );

  beforeAll(async () => {
    await run((c) =>
      c.query('INSERT INTO registry."user" (id, username) VALUES ($1, $2)', [user, user]),
    );
    // The first agent of a user becomes its default agent, which cannot be archived.
    await create();
  });

  afterAll(async () => {
    await pool.end();
  });

  it('is seeded with the computer grant and deleted with the agent on purge', async () => {
    const id = await create();
    expect(await conditionsOf(id)).toEqual([START_PROGRAM_RULE]);
    await run((c) => archiveAgentTx(c, { userId: user, agentId: id, expectedVersion: 1 }));
    await run((c) => purgeAgentTx(c, { userId: user, agentId: id, eventId: unique() }));
    expect(await conditionsOf(id)).toEqual([]);
  });

  it('lets registry_service insert exactly that rule and no other computer rule', async () => {
    const id = await create();
    await run((c) => c.query('DELETE FROM policy.policy_rule WHERE scope_ref = $1', [id]));
    await asRegistry(pool, user, async (c) => {
      await insert(c, id, START_PROGRAM_RULE);
      const seen = await c.query('SELECT 1 FROM policy.policy_rule WHERE scope_ref = $1', [id]);
      expect(seen.rows).toHaveLength(1);
      await c.query('SAVEPOINT s');
      await expect(insert(c, id, { tool_ref: 'computer@*:exec' })).rejects.toMatchObject({
        code: '42501',
      });
      await c.query('ROLLBACK TO s');
    });
  });
});
