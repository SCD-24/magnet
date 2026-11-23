import { withUserContext } from '@magnet/db';
import pg from 'pg';
import { createAgentTx } from './agents.js';
import { setAgentToolsTx } from './agent-tools.js';

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const TAIL_LEN = 25;
const SUFFIX_LEN = 10;
export const unique = (): string =>
  '0' + Array.from({ length: TAIL_LEN }, () => CROCKFORD[Math.floor(Math.random() * 32)]).join('');
export const handleName = (): string => `@t${unique().slice(-SUFFIX_LEN).toLowerCase()}`;
export const bytes = (v: unknown): Uint8Array => new TextEncoder().encode(JSON.stringify(v));

export const WEB_FETCH = { tool_id: 'web_fetch', version: 1, actions: ['fetch'] };
export const WEB_SEARCH = { tool_id: 'web_search', version: 1, actions: ['search'] };
export const FILES = { tool_id: 'files', version: 1, actions: ['read', 'write', 'list', 'delete'] };
export const ROUTINES = { tool_id: 'routines', version: 1, actions: ['delete'] };
export const COMPUTER = { tool_id: 'computer', version: 1, actions: ['exec'] };
export const OTHER = { tool_id: 'custom-tool', version: 1, actions: ['go'] };
export const toPut = (t: { tool_id: string; version: number; actions: string[] }): object => ({
  toolId: t.tool_id,
  version: t.version,
  actions: t.actions,
});
export const specWith = (tools: object[]): object => ({
  name: 'a',
  instructions: 'x',
  model: { provider: 'anthropic', id: 'm1' },
  tools,
});

/** Helpers bound to one pool and one user, shared by the first-party grant DB test files. */
export const grantHelpers = (pool: pg.Pool, user: string) => {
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
  return { run, create, grants, setTools };
};
