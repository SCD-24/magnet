import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Code, ConnectError } from '@connectrpc/connect';
import { withUserContext } from '@magnet/db';
import pg from 'pg';
import {
  approveAgentRequestTx,
  createAgentRequestTx,
  listAgentRequestsTx,
  rejectAgentRequestTx,
} from './agent-requests.js';
import { createAgentTx } from './agents.js';

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const TAIL_LEN = 25;
const SUFFIX_LEN = 10;
const unique = (): string =>
  '0' + Array.from({ length: TAIL_LEN }, () => CROCKFORD[Math.floor(Math.random() * 32)]).join('');
const handleName = (): string => `@q${unique().slice(-SUFFIX_LEN).toLowerCase()}`;
const bytes = (v: unknown): Uint8Array => new TextEncoder().encode(JSON.stringify(v));
const spec = {
  name: 'a',
  instructions: 'x',
  model: { provider: 'anthropic', id: 'm1' },
  tools: [],
};

const hasDb = Boolean(process.env.DATABASE_URL);
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });

// Skipped without DATABASE_URL: these tests need a migrated Postgres.
// Rows are left in place (agent_definition rows are immutable); IDs are random per run.
describe.skipIf(!hasDb)('agent requests (requires DATABASE_URL)', () => {
  const user = unique();
  let requester = '';
  const run = <T>(fn: (c: pg.PoolClient) => Promise<T>): Promise<T> =>
    withUserContext(pool, user, fn);
  const propose = (): Promise<{ id?: string }> =>
    run((c) =>
      createAgentRequestTx(c, {
        userId: user,
        requestedByAgentId: requester,
        proposedSpecJson: bytes(spec),
        reason: 'need helper',
      }),
    );

  beforeAll(async () => {
    await run((c) =>
      c.query('INSERT INTO registry."user" (id, username) VALUES ($1, $2)', [user, user]),
    );
    requester = (
      await run((c) =>
        createAgentTx(c, { userId: user, handle: handleName(), specJson: bytes(spec) }),
      )
    ).id;
  });

  afterAll(async () => {
    await pool.end();
  });

  it('creating a request does not create an agent', async () => {
    const before = await run((c) => c.query('SELECT count(*)::int AS n FROM registry.agent'));
    const created = await propose();
    const after = await run((c) => c.query('SELECT count(*)::int AS n FROM registry.agent'));
    expect(after.rows[0]).toEqual(before.rows[0]);
    const list = await run((c) =>
      listAgentRequestsTx(c, { userId: user, status: 'pending', pageSize: 0, pageToken: '' }),
    );
    expect(list.requests?.some((r) => r.id === created.id)).toBe(true);
  });

  it('approval creates an agent; a concurrent double approve creates only one', async () => {
    const { id } = await propose();
    const approve = (): Promise<unknown> =>
      run((c) => approveAgentRequestTx(c, { userId: user, requestId: id, handle: handleName() }));
    const results = await Promise.allSettled([approve(), approve()]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
    expect(ConnectError.from(rejected.reason)).toMatchObject({
      code: Code.FailedPrecondition,
      rawMessage: 'request_not_pending',
    });
    const rows = await run((c) =>
      c.query(
        'SELECT count(*)::int AS n FROM registry.agent WHERE id = (SELECT created_agent_id FROM registry.agent_request WHERE id = $1)',
        [id],
      ),
    );
    expect(rows.rows[0]).toEqual({ n: 1 });
  });

  it('reject marks the request rejected and blocks approval', async () => {
    const { id } = await propose();
    const rejected = await run((c) => rejectAgentRequestTx(c, { userId: user, requestId: id }));
    expect(rejected.status).toBe('rejected');
    const err = await run((c) =>
      approveAgentRequestTx(c, { userId: user, requestId: id, handle: handleName() }),
    ).catch((e: unknown) => e);
    expect(ConnectError.from(err).rawMessage).toBe('request_not_pending');
  });
});
