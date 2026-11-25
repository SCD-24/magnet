import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Code, ConnectError } from '@connectrpc/connect';
import { withUserContext } from '@magnet/db';
import pg from 'pg';
import { renameHandle, resolveHandle, claimHandle } from './handles.js';
import { unique } from './test-support.js';

const SUFFIX_LEN = 10;
const suffix = (): string => unique().slice(-SUFFIX_LEN).toLowerCase();

const hasDb = Boolean(process.env.DATABASE_URL);
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });

// Skipped without DATABASE_URL: these tests need a migrated Postgres.
// Rows are left in place (agent_definition rows are immutable); IDs are random per run.
describe.skipIf(!hasDb)('handles (requires DATABASE_URL)', () => {
  const owner = unique();
  const other = unique();
  const agent = unique();
  const agent2 = unique();
  const agent3 = unique();
  const otherAgent = unique();
  const seed = async (user: string, id: string, handle: string): Promise<void> => {
    await withUserContext(pool, user, async (c) => {
      await c.query('INSERT INTO registry.agent (id, owner_id, status) VALUES ($1, $2, $3)', [
        id,
        user,
        'active',
      ]);
      await claimHandle(c, handle, id, user);
      await c.query('UPDATE registry.agent SET handle = $2 WHERE id = $1', [id, handle]);
    });
  };
  const h1 = `@a${suffix()}`;

  beforeAll(async () => {
    for (const u of [owner, other]) {
      await withUserContext(pool, u, (c) =>
        c.query('INSERT INTO registry."user" (id, username) VALUES ($1, $2)', [u, u]),
      );
    }
    await seed(owner, agent, h1);
    await seed(owner, agent2, `@b${suffix()}`);
    await seed(other, otherAgent, `@c${suffix()}`);
  });

  afterAll(async () => {
    await pool.end();
  });

  it('rejects a duplicate handle with AlreadyExists', async () => {
    const err = await withUserContext(pool, other, (c) =>
      claimHandle(c, h1, otherAgent, other),
    ).catch((e: unknown) => e);
    expect(ConnectError.from(err).code).toBe(Code.AlreadyExists);
  });

  it('only one of two concurrent claimers wins', async () => {
    const h = `@r${suffix()}`;
    const results = await Promise.allSettled([
      withUserContext(pool, owner, (c) => claimHandle(c, h, agent, owner)),
      withUserContext(pool, other, (c) => claimHandle(c, h, otherAgent, other)),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
  });

  it('rename leaves a redirect and reserves the old handle', async () => {
    const next = `@n${suffix()}`;
    await withUserContext(pool, owner, async (c) => {
      await renameHandle(c, { id: agent, owner_id: owner, handle: h1 }, next);
    });
    const old = await resolveHandle(pool, h1);
    expect(old).toEqual({ agentId: agent, canonicalHandle: next, redirected: true });
    expect((await resolveHandle(pool, next)).redirected).toBe(false);
    const err = await withUserContext(pool, other, (c) =>
      claimHandle(c, h1, otherAgent, other),
    ).catch((e: unknown) => e);
    expect(ConnectError.from(err).code).toBe(Code.AlreadyExists);
  });

  it('expired redirect stops resolving and another owner can claim it', async () => {
    const old = `@e${suffix()}`;
    const next = `@f${suffix()}`;
    await withUserContext(pool, owner, async (c) => {
      await claimHandle(c, old, agent2, owner);
      await c.query('UPDATE registry.agent SET handle = $2 WHERE id = $1', [agent2, old]);
      await renameHandle(c, { id: agent2, owner_id: owner, handle: old }, next);
      await c.query(
        "UPDATE registry.handle SET expires_at = now() - interval '1 day' WHERE handle = $1",
        [old],
      );
    });
    const err = await resolveHandle(pool, old).catch((e: unknown) => e);
    expect(ConnectError.from(err).code).toBe(Code.NotFound);
    await withUserContext(pool, other, (c) => claimHandle(c, old, otherAgent, other));
    expect(await resolveHandle(pool, old)).toMatchObject({
      agentId: otherAgent,
      redirected: false,
    });
  });

  it('every handle in a chain and a rename back keeps redirecting to the agent', async () => {
    const [a, b, c] = [`@x${suffix()}`, `@y${suffix()}`, `@z${suffix()}`];
    await seed(owner, agent3, a);
    await withUserContext(pool, owner, async (cl) => {
      await renameHandle(cl, { id: agent3, owner_id: owner, handle: a }, b);
      await renameHandle(cl, { id: agent3, owner_id: owner, handle: b }, c);
      await renameHandle(cl, { id: agent3, owner_id: owner, handle: c }, a);
    });
    expect(await resolveHandle(pool, a)).toEqual({
      agentId: agent3,
      canonicalHandle: a,
      redirected: false,
    });
    for (const old of [b, c]) {
      expect(await resolveHandle(pool, old)).toEqual({
        agentId: agent3,
        canonicalHandle: a,
        redirected: true,
      });
    }
  });
});
