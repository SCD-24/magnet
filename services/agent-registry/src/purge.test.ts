import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Code, ConnectError, createContextValues } from '@connectrpc/connect';
import type { HandlerContext } from '@connectrpc/connect';
import { withUserContext } from '@magnet/db';
import { peerSpiffeId, spiffeId } from '@magnet/service-kit';
import pg from 'pg';
import { ALLOWED_CALLERS, createAdminHandlers } from './admin.js';
import { archiveAgentTx, createAgentTx, getAgentTx } from './agents.js';
import { purgeAgentTx } from './purge.js';
import { claimHandle } from './handles.js';

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const TAIL_LEN = 25;
const SUFFIX_LEN = 10;
const unique = (): string =>
  '0' + Array.from({ length: TAIL_LEN }, () => CROCKFORD[Math.floor(Math.random() * 32)]).join('');
const handleName = (): string => `@t${unique().slice(-SUFFIX_LEN).toLowerCase()}`;
const spec = {
  name: 'a',
  instructions: 'x',
  model: { provider: 'anthropic', id: 'm1' },
  tools: [],
  triggers: {},
};

const hasDb = Boolean(process.env.DATABASE_URL);
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
const codeOf = async (p: Promise<unknown>): Promise<Code> =>
  ConnectError.from(await p.then(() => undefined).catch((e: unknown) => e)).code;
const ctxFor = (service: string): HandlerContext =>
  ({ values: createContextValues().set(peerSpiffeId, spiffeId(service)) }) as HandlerContext;

describe('PurgeAgent caller check', () => {
  it('is platform-api only', async () => {
    expect(ALLOWED_CALLERS.purgeAgent).toEqual([spiffeId('platform-api')]);
    const handlers = createAdminHandlers(pool);
    for (const peer of ['agent-runtime', 'channel-gateway', 'task-scheduler', 'memory-engine']) {
      const call = Promise.resolve().then(() => handlers.purgeAgent({} as never, ctxFor(peer)));
      expect(await codeOf(call)).toBe(Code.PermissionDenied);
    }
  });

  it('rejects a malformed user id for platform-api', async () => {
    const handlers = createAdminHandlers(pool);
    const call = Promise.resolve().then(() =>
      handlers.purgeAgent(
        { userId: 'bad', agentId: unique(), eventId: unique() } as never,
        ctxFor('platform-api'),
      ),
    );
    expect(await codeOf(call)).toBe(Code.InvalidArgument);
  });
});

// Skipped without DATABASE_URL: these tests need a migrated Postgres (migration 0051).
describe.skipIf(!hasDb)('purgeAgentTx (requires DATABASE_URL)', () => {
  const user = unique();
  const other = unique();
  const run = <T>(u: string, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> =>
    withUserContext(pool, u, fn);
  const mk = async (u = user): Promise<{ id: string; handle: string }> => {
    const handle = handleName();
    const row = await run(u, (c) =>
      createAgentTx(c, {
        userId: u,
        handle,
        specJson: new TextEncoder().encode(JSON.stringify(spec)),
      }),
    );
    return { id: row.id, handle };
  };
  const archive = (id: string): Promise<unknown> =>
    run(user, (c) => archiveAgentTx(c, { userId: user, agentId: id, expectedVersion: 1 }));
  const purge = (id: string, u = user, eventId = unique()): Promise<unknown> =>
    run(u, (c) => purgeAgentTx(c, { userId: u, agentId: id, eventId }));
  const count = async (sql: string, id: string): Promise<number> =>
    Number((await run(user, (c) => c.query<{ n: string }>(sql, [id]))).rows[0]?.n);

  beforeAll(async () => {
    for (const u of [user, other]) {
      await run(u, (c) =>
        c.query('INSERT INTO registry."user" (id, username) VALUES ($1, $2)', [u, u]),
      );
    }
    // The first agent created becomes the user's default agent.
    await mk();
  });

  afterAll(async () => {
    await pool.end();
  });

  it('deletes an archived agent with its definitions and frees the handle', async () => {
    const { id, handle } = await mk();
    await archive(id);
    await purge(id);
    expect(await count('SELECT count(*) AS n FROM registry.agent WHERE id = $1', id)).toBe(0);
    expect(
      await count('SELECT count(*) AS n FROM registry.agent_definition WHERE agent_id = $1', id),
    ).toBe(0);
    expect(await count('SELECT count(*) AS n FROM registry.handle WHERE agent_id = $1', id)).toBe(
      0,
    );
    // The agent.deleted event is read back in packages/db migrations.test.ts (the registry role cannot read event_log).
    const reclaimed = unique();
    await run(other, async (c) => {
      await c.query('INSERT INTO registry.agent (id, owner_id, status) VALUES ($1, $2, $3)', [
        reclaimed,
        other,
        'active',
      ]);
      await claimHandle(c, handle, reclaimed, other);
    });
  });

  it('refuses an agent that is not archived and leaves it untouched', async () => {
    const { id } = await mk();
    const err = await purge(id).catch((e: unknown) => ConnectError.from(e));
    expect((err as ConnectError).code).toBe(Code.FailedPrecondition);
    expect((err as ConnectError).rawMessage).toBe('not_archived');
    const agent = await run(user, (c) => getAgentTx(c, { userId: user, agentId: id }));
    expect(agent.status).toBe('active');
  });

  it('is NotFound for another tenant, an unknown agent and an already purged agent', async () => {
    const { id } = await mk();
    await archive(id);
    expect(await codeOf(purge(id, other))).toBe(Code.NotFound);
    expect(await codeOf(purge(unique()))).toBe(Code.NotFound);
    await purge(id);
    expect(await codeOf(purge(id))).toBe(Code.NotFound);
  });
});
