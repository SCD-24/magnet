import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Code, ConnectError } from '@connectrpc/connect';
import type { Client } from '@connectrpc/connect';
import { Agents } from '@magnet/guard-proto';
import type { GrpcServer } from '@magnet/service-kit';
import { withUserContext } from '@magnet/db';
import pg from 'pg';
import { archiveAgentTx, createAgentTx, registerAgents, renameHandleTx } from './agents.js';
import { codeOf, handleName, startTestClient, unique } from './test-support.js';

const hasDb = Boolean(process.env.DATABASE_URL);
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
let server: GrpcServer;
let client: Client<typeof Agents>;

beforeAll(async () => {
  const started = await startTestClient(Agents, (r) => registerAgents(r, pool));
  server = started.server;
  client = started.client;
});

afterAll(async () => {
  await server.close();
  await pool.end();
});

describe.skipIf(!hasDb)('Agents (requires DATABASE_URL)', () => {
  const userA = unique();
  const userB = unique();
  const agents = [unique(), unique(), unique()];
  const otherAgent = unique();
  const handles = agents.map((_, i) => `h${userA.toLowerCase()}-${i}`);

  async function insert(
    user: string,
    id: string,
    handle: string,
    model?: { provider: string; id: string },
    profile: { name?: string; description?: string } = {},
  ): Promise<void> {
    await withUserContext(pool, user, async (c) => {
      await c.query(
        'INSERT INTO registry.agent (id, owner_id, handle, status, active_definition_version) VALUES ($1, $2, $3, $4, 1)',
        [id, user, handle, 'active'],
      );
      await c.query(
        'INSERT INTO registry.agent_definition (agent_id, version, spec) VALUES ($1, 1, $2)',
        [
          id,
          JSON.stringify({
            instructions: 'be nice',
            model_class: 'coordinator',
            ...profile,
            ...(model === undefined ? {} : { model }),
            tools: [{ tool_id: 'tool-x', version: 2, actions: ['read', 'write'] }],
          }),
        ],
      );
    });
  }

  beforeAll(async () => {
    for (const u of [userA, userB]) {
      await withUserContext(pool, u, (c) =>
        c.query('INSERT INTO registry."user" (id, username) VALUES ($1, $2)', [
          u,
          `u${u.toLowerCase()}`,
        ]),
      );
    }
    for (const [i, id] of agents.entries()) await insert(userA, id, handles[i] ?? '');
    await insert(userB, otherAgent, `h${userB.toLowerCase()}`, {
      provider: 'anthropic',
      id: 'claude-sonnet-4-5',
    });
    await withUserContext(pool, userA, (c) =>
      c.query('UPDATE registry."user" SET default_agent_id = $1 WHERE id = $2', [agents[0], userA]),
    );
  });

  // No cleanup: 0011_registry_lifecycle makes agent_definition rows undeletable, so the
  // agents cannot be deleted either. Ids are unique per run, as in the other DB tests.

  it('gets, resolves and defaults with definition fields', async () => {
    const got = await client.getAgent({ userId: userA, agentId: agents[1] ?? '' });
    expect(got.instructions).toBe('be nice');
    expect(got.modelClass).toBe('coordinator');
    expect(got.modelProvider).toBe('');
    expect(got.modelId).toBe('');
    const withModel = await client.getAgent({ userId: userB, agentId: otherAgent });
    expect(withModel.modelProvider).toBe('anthropic');
    expect(withModel.modelId).toBe('claude-sonnet-4-5');
    expect(got.definitionVersion).toBe('1');
    expect(got.tools).toHaveLength(1);
    expect(got.tools[0]?.toolId).toBe('tool-x');
    expect(got.tools[0]?.version).toBe(2);
    expect(got.tools[0]?.actions).toEqual(['read', 'write']);
    const byHandle = await client.resolveHandle({ userId: userA, handle: handles[2] ?? '' });
    expect(byHandle.id).toBe(agents[2]);
    const def = await client.getDefaultAgent({ userId: userA });
    expect(def.id).toBe(agents[0]);
  });

  it('serves a pinned definition version and defaults 0 to the active one', async () => {
    // A dedicated owner keeps this agent out of userA's list assertions.
    const owner = unique();
    const id = unique();
    const pinnedMate = unique();
    await withUserContext(pool, owner, (c) =>
      c.query('INSERT INTO registry."user" (id, username) VALUES ($1, $2)', [
        owner,
        `u${owner.toLowerCase()}`,
      ]),
    );
    await insert(owner, id, `h${id.toLowerCase()}`);
    await withUserContext(pool, owner, async (c) => {
      await c.query(
        'INSERT INTO registry.agent_definition (agent_id, version, spec) VALUES ($1, 2, $2)',
        [
          id,
          JSON.stringify({
            instructions: 'be bold',
            model_class: 'coordinator',
            tools: [],
            collaboration: { can_delegate_to: [pinnedMate] },
          }),
        ],
      );
      await c.query('UPDATE registry.agent SET active_definition_version = 2 WHERE id = $1', [id]);
    });
    const pinned = await client.getAgent({ userId: owner, agentId: id, definitionVersion: 1 });
    expect(pinned.definitionVersion).toBe('1');
    expect(pinned.instructions).toBe('be nice');
    expect(pinned.tools[0]?.toolId).toBe('tool-x');
    expect(pinned.canDelegateTo).toEqual([]);
    const active = await client.getAgent({ userId: owner, agentId: id, definitionVersion: 0 });
    expect(active.definitionVersion).toBe('2');
    expect(active.instructions).toBe('be bold');
    expect(active.canDelegateTo).toEqual([pinnedMate]);
    expect(active.tools).toHaveLength(0);
    const missing = await client
      .getAgent({ userId: owner, agentId: id, definitionVersion: 9 })
      .catch((e: unknown) => e);
    expect(ConnectError.from(missing).code).toBe(Code.NotFound);
    const foreign = await client
      .getAgent({ userId: userA, agentId: id, definitionVersion: 1 })
      .catch((e: unknown) => e);
    expect(ConnectError.from(foreign).code).toBe(Code.NotFound);
  });

  it('returns NotFound for another user agent', async () => {
    const err = await client
      .getAgent({ userId: userA, agentId: otherAgent })
      .catch((e: unknown) => e);
    expect(ConnectError.from(err).code).toBe(Code.NotFound);
  });

  it('paginates ordered by handle', async () => {
    const p1 = await client.listAgents({ userId: userA, pageSize: 2 });
    expect(p1.agents.map((a) => a.handle)).toEqual(handles.slice(0, 2));
    expect(p1.agents.every((a) => a.tools[0]?.toolId === 'tool-x')).toBe(true);
    expect(p1.nextPageToken).not.toBe('');
    const p2 = await client.listAgents({ userId: userA, pageSize: 2, pageToken: p1.nextPageToken });
    expect(p2.agents.map((a) => a.handle)).toEqual(handles.slice(2));
    expect(p2.nextPageToken).toBe('');
  });

  // Archive (#266): the runtime view must not route to an archived agent.
  it('hides an archived agent from get, resolve, default and list unless include_archived', async () => {
    const user = unique();
    const keep = unique();
    const gone = unique();
    const keepHandle = `k${user.toLowerCase()}`;
    const goneHandle = `g${user.toLowerCase()}`;
    await withUserContext(pool, user, (c) =>
      c.query('INSERT INTO registry."user" (id, username) VALUES ($1, $2)', [
        user,
        `u${user.toLowerCase()}`,
      ]),
    );
    await insert(user, keep, keepHandle);
    await insert(user, gone, goneHandle);
    await withUserContext(pool, user, async (c) => {
      await c.query('UPDATE registry."user" SET default_agent_id = $1 WHERE id = $2', [gone, user]);
      await c.query(
        "UPDATE registry.agent SET status = 'archived', archived_at = now() WHERE id = $1",
        [gone],
      );
    });
    const code = async (p: Promise<unknown>): Promise<Code> =>
      ConnectError.from(await p.then(() => undefined).catch((e: unknown) => e)).code;
    expect(await code(client.getAgent({ userId: user, agentId: gone }))).toBe(Code.NotFound);
    expect(await code(client.resolveHandle({ userId: user, handle: goneHandle }))).toBe(
      Code.NotFound,
    );
    expect(await code(client.getDefaultAgent({ userId: user }))).toBe(Code.NotFound);
    const listed = await client.listAgents({ userId: user, pageSize: 50 });
    expect(listed.agents.map((a) => a.id)).toEqual([keep]);
    const all = await client.listAgents({ userId: user, pageSize: 50, includeArchived: true });
    expect(all.agents.map((a) => a.id)).toEqual([gone, keep]);
    const shown = await client.getAgent({ userId: user, agentId: gone, includeArchived: true });
    expect(shown.status).toBe('archived');
    expect((await client.resolveHandle({ userId: user, handle: keepHandle })).id).toBe(keep);
  });

  // The agent-runtime teammate roster (#263) reads this RPC: a user's roster must never carry
  // another tenant's agents, and must carry the title (spec.name) and description.
  it("never lists another user's agents and returns name and description", async () => {
    const userC = unique();
    const richAgent = unique();
    await withUserContext(pool, userC, (c) =>
      c.query('INSERT INTO registry."user" (id, username) VALUES ($1, $2)', [
        userC,
        `u${userC.toLowerCase()}`,
      ]),
    );
    await insert(userC, richAgent, `h${userC.toLowerCase()}`, undefined, {
      name: 'Researcher',
      description: 'Finds sources',
    });
    const forA = await client.listAgents({ userId: userA, pageSize: 50 });
    const ids = forA.agents.map((a) => a.id);
    expect(ids).toEqual(agents);
    expect(ids).not.toContain(otherAgent);
    expect(ids).not.toContain(richAgent);
    const forC = await client.listAgents({ userId: userC, pageSize: 50 });
    expect(forC.agents.map((a) => a.id)).toEqual([richAgent]);
    expect(forC.agents[0]?.name).toBe('Researcher');
    expect(forC.agents[0]?.description).toBe('Finds sources');
  });

  // Issue #377: broadcast handles are reserved for create and rename, but legacy rows still resolve.
  it('refuses reserved handles on create and rename, allows look-alikes, still resolves legacy', async () => {
    const user = unique();
    const legacy = unique();
    const run = <T>(fn: (c: pg.PoolClient) => Promise<T>): Promise<T> =>
      withUserContext(pool, user, fn);
    const specJson = new TextEncoder().encode(
      JSON.stringify({
        name: 'a',
        instructions: 'x',
        model: { provider: 'anthropic', id: 'm1' },
        tools: [],
      }),
    );
    const code = async (p: Promise<unknown>): Promise<Code | undefined> =>
      ConnectError.from(await p.then(() => undefined).catch((e: unknown) => e)).code;
    await run((c) =>
      c.query('INSERT INTO registry."user" (id, username) VALUES ($1, $2)', [
        user,
        `u${user.toLowerCase()}`,
      ]),
    );
    const own = await run((c) =>
      createAgentTx(c, { userId: user, handle: `@o${user.toLowerCase()}`, specJson }),
    );
    for (const handle of ['@here', '@EVERYONE', '@All']) {
      expect(await code(run((c) => createAgentTx(c, { userId: user, handle, specJson })))).toBe(
        Code.AlreadyExists,
      );
      expect(
        await code(
          run((c) => renameHandleTx(c, { userId: user, agentId: own.id, newHandle: handle })),
        ),
      ).toBe(Code.AlreadyExists);
    }
    const lookAlike = `@here-${user.toLowerCase().slice(-8)}`;
    expect(
      (await run((c) => createAgentTx(c, { userId: user, handle: lookAlike, specJson }))).handle,
    ).toBe(lookAlike);
    // Handles are global and test rows persist, so an earlier run may already own the legacy @all.
    const taken = await pool.query<{ owner_id: string }>(
      "SELECT owner_id FROM registry.handle WHERE handle = '@all'",
    );
    const legacyOwner = taken.rows[0]?.owner_id ?? user;
    if (taken.rowCount === 0) {
      await insert(user, legacy, '@all');
      await run((c) =>
        c.query(
          "INSERT INTO registry.handle (handle, agent_id, owner_id, state) VALUES ('@all', $1, $2, 'active')",
          [legacy, user],
        ),
      );
    }
    expect((await client.resolveHandle({ userId: legacyOwner, handle: '@all' })).id).not.toBe('');
  });
  describe('resolveHandle follows own redirects', () => {
    const user = unique();
    const specJson = new TextEncoder().encode(
      JSON.stringify({
        name: 'a',
        instructions: 'x',
        model: { provider: 'anthropic', id: 'm1' },
        tools: [],
      }),
    );
    const run = <T>(fn: (c: pg.PoolClient) => Promise<T>): Promise<T> =>
      withUserContext(pool, user, fn);
    const create = (handle: string): Promise<{ id: string }> =>
      run((c) => createAgentTx(c, { userId: user, handle, specJson }));
    const rename = (agentId: string, newHandle: string): Promise<unknown> =>
      run((c) => renameHandleTx(c, { userId: user, agentId, newHandle }));
    const resolve = (handle: string, userId = user): Promise<string> =>
      client.resolveHandle({ userId, handle }).then((a) => a.id);

    beforeAll(async () => {
      await run((c) =>
        c.query('INSERT INTO registry."user" (id, username) VALUES ($1, $2)', [
          user,
          `u${user.toLowerCase()}`,
        ]),
      );
    });

    it('resolves the old handle after one and two renames and after renaming back', async () => {
      const [a, b, c] = [handleName(), handleName(), handleName()];
      const { id } = await create(a);
      await rename(id, b);
      expect([await resolve(a), await resolve(b)]).toEqual([id, id]);
      await rename(id, c);
      expect([await resolve(a), await resolve(b), await resolve(c)]).toEqual([id, id, id]);
      await rename(id, a);
      expect([await resolve(a), await resolve(b), await resolve(c)]).toEqual([id, id, id]);
    });

    it('is NotFound for an expired redirect and for another user redirect', async () => {
      const [a, b] = [handleName(), handleName()];
      const { id } = await create(a);
      await rename(id, b);
      expect(await codeOf(resolve(a, userB))).toBe(Code.NotFound);
      await run((c) =>
        c.query(
          "UPDATE registry.handle SET expires_at = now() - interval '1 day' WHERE handle = $1",
          [a],
        ),
      );
      expect(await codeOf(resolve(a))).toBe(Code.NotFound);
      expect(await resolve(b)).toBe(id);
    });

    it('is NotFound for an archived agent and refuses renaming it', async () => {
      await create(handleName());
      const [a, b] = [handleName(), handleName()];
      const { id } = await create(a);
      await rename(id, b);
      await run((c) => archiveAgentTx(c, { userId: user, agentId: id, expectedVersion: 1 }));
      expect(await codeOf(resolve(a))).toBe(Code.NotFound);
      expect(await codeOf(resolve(b))).toBe(Code.NotFound);
      expect(await codeOf(rename(id, handleName()))).toBe(Code.FailedPrecondition);
    });

    it('resolves a handle re-claimed by another own agent to that agent', async () => {
      const [a, b] = [handleName(), handleName()];
      const first = await create(a);
      const second = await create(handleName());
      await rename(first.id, b);
      await rename(second.id, a);
      expect(await resolve(a)).toBe(second.id);
      expect(await resolve(b)).toBe(first.id);
    });
  });
});
