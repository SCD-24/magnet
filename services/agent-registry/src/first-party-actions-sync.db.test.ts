import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { withUserContext } from '@magnet/db';
import pg from 'pg';
import { createAgentTx } from './agents.js';
import { setAgentToolsTx } from './agent-tools.js';

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const TAIL_LEN = 25;
const SUFFIX_LEN = 10;
const unique = (): string =>
  '0' + Array.from({ length: TAIL_LEN }, () => CROCKFORD[Math.floor(Math.random() * 32)]).join('');
const handleName = (): string => '@t' + unique().slice(-SUFFIX_LEN).toLowerCase();

const WEB_FETCH = { tool_id: 'web_fetch', version: 1, actions: ['fetch'] };
const FILES = { tool_id: 'files', version: 1, actions: ['read', 'write', 'list', 'delete'] };
const BAD_FILES = { tool_id: 'files', version: 1, actions: ['read', 'readfile'] };
const toPut = (t: { tool_id: string; version: number; actions: string[] }): object => ({
  toolId: t.tool_id,
  version: t.version,
  actions: t.actions,
});
const specWith = (tools: object[]): Uint8Array =>
  new TextEncoder().encode(
    JSON.stringify({
      name: 'a',
      instructions: 'x',
      model: { provider: 'anthropic', id: 'm1' },
      tools,
    }),
  );

const hasDb = Boolean(process.env.DATABASE_URL);
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });

// #830: a first-party action name the tool does not have would be written as a grant that the
// Guard answers action_not_granted for, so the sync must fail loudly and write nothing instead.
describe.skipIf(!hasDb)('first-party action names at sync time (requires DATABASE_URL)', () => {
  const user = unique();
  const run = <T>(fn: (c: pg.PoolClient) => Promise<T>): Promise<T> =>
    withUserContext(pool, user, fn);
  const create = async (tools: object[]): Promise<string> =>
    (
      await run((c) =>
        createAgentTx(c, { userId: user, handle: handleName(), specJson: specWith(tools) }),
      )
    ).id;
  const grantRows = async (agentId: string): Promise<[string, string[]][]> =>
    (
      await run((c) =>
        c.query<{ tool_id: string; actions: string[] | null }>(
          'SELECT tool_id, actions FROM policy."grant" WHERE agent_id = $1 ORDER BY tool_id',
          [agentId],
        ),
      )
    ).rows.map((r) => [r.tool_id, (r.actions ?? ['NULL']).slice().sort()]);

  beforeAll(async () => {
    await run((c) =>
      c.query('INSERT INTO registry."user" (id, username) VALUES ($1, $2)', [user, user]),
    );
  });

  afterAll(async () => {
    await pool.end();
  });

  it('refuses to create an agent whose first-party entry names an unknown action', async () => {
    await expect(create([WEB_FETCH, BAD_FILES])).rejects.toThrow(
      /first_party_action_mismatch.*files:readfile/,
    );
  });

  it('refuses an allowlist change to an unknown action and leaves the grants as they were', async () => {
    const id = await create([WEB_FETCH, FILES]);
    await expect(
      run((c) =>
        setAgentToolsTx(c, {
          userId: user,
          agentId: id,
          tools: [WEB_FETCH, BAD_FILES].map(toPut) as never,
          expectedVersion: 1,
          acknowledge: true,
        }),
      ),
    ).rejects.toThrow(/first_party_action_mismatch.*files:readfile/);
    expect(await grantRows(id)).toEqual([
      ['files', ['delete', 'list', 'read', 'write']],
      ['web_fetch', ['fetch']],
    ]);
  });
});
