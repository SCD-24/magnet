import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { Code } from '@connectrpc/connect';
import { withUserContext } from '@magnet/db';
import pg from 'pg';
import { archiveAgentTx, createAgentTx } from './agents.js';
import { setDefaultAgentTx } from './default-agent.js';
import { codeOf, handleName, unique } from './test-support.js';

const spec = {
  name: 'a',
  instructions: 'x',
  model: { provider: 'anthropic', id: 'm1' },
  tools: [],
  triggers: { crons: ['0 9 * * *'] },
};

const hasDb = Boolean(process.env.DATABASE_URL);
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });

// Skipped without DATABASE_URL: these tests need a migrated Postgres.
describe.skipIf(!hasDb)('setDefaultAgentTx (requires DATABASE_URL)', () => {
  let user = '';
  let other = '';
  const run = <T>(u: string, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> =>
    withUserContext(pool, u, fn);
  const mk = async (u = user): Promise<string> =>
    (
      await run(u, (c) =>
        createAgentTx(c, {
          userId: u,
          handle: handleName(),
          specJson: new TextEncoder().encode(JSON.stringify(spec)),
        }),
      )
    ).id;
  const setDefault = (agentId: string, u = user): Promise<{ id?: string }> =>
    run(u, (c) => setDefaultAgentTx(c, { userId: u, agentId }));
  const currentDefault = async (): Promise<string | null> =>
    (
      await run(user, (c) =>
        c.query<{ default_agent_id: string | null }>(
          'SELECT default_agent_id FROM registry."user" WHERE id = $1',
          [user],
        ),
      )
    ).rows[0]?.default_agent_id ?? null;
  const archive = (agentId: string): Promise<unknown> =>
    run(user, (c) => archiveAgentTx(c, { userId: user, agentId, expectedVersion: 1 }));
  const newUser = async (): Promise<string> => {
    const id = unique();
    await run(id, (c) =>
      c.query('INSERT INTO registry."user" (id, username) VALUES ($1, $2)', [id, id]),
    );
    return id;
  };
  let first = '';

  // Each test gets a fresh user and default agent, so no test depends on another.
  beforeEach(async () => {
    user = await newUser();
    other = await newUser();
    // The first agent created becomes the user's default agent.
    first = await mk();
  });

  afterAll(async () => {
    await pool.end();
  });

  it('moves the default; the old default can then be archived', async () => {
    const second = await mk();
    expect((await setDefault(second)).id).toBe(second);
    expect(await currentDefault()).toBe(second);
    await expect(archive(first)).resolves.toMatchObject({ status: 'archived' });
  });

  it('is a no-op when the agent is already the default', async () => {
    expect(await currentDefault()).toBe(first);
    expect((await setDefault(first)).id).toBe(first);
    expect(await currentDefault()).toBe(first);
  });

  it('is NotFound for another user’s agent', async () => {
    const theirs = await mk(other);
    expect(await codeOf(setDefault(theirs))).toBe(Code.NotFound);
  });

  it('is NotFound for an unknown agent', async () => {
    expect(await codeOf(setDefault('01ARZ3NDEKTSV4RRFFQ69G5FAV'))).toBe(Code.NotFound);
  });

  it('is FailedPrecondition not_active for an archived agent', async () => {
    // Archiving refuses the default agent, so move the default off `first` before archiving it.
    const second = await mk();
    await setDefault(second);
    await expect(archive(first)).resolves.toMatchObject({ status: 'archived' });
    expect(await codeOf(setDefault(first))).toBe(Code.FailedPrecondition);
    await expect(setDefault(first)).rejects.toThrow('not_active');
  });
});
