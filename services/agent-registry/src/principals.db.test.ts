import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Code, ConnectError } from '@connectrpc/connect';
import type { Client } from '@connectrpc/connect';
import { GrantMode, Principals } from '@magnet/guard-proto';
import type { GrpcServer } from '@magnet/service-kit';
import { withUserContext } from '@magnet/db';
import pg from 'pg';
import { claimHandle, renameHandle } from './handles.js';
import { registerPrincipals } from './principals.js';
import { handleName, startTestClient, unique } from './test-support.js';

const hasDb = Boolean(process.env.DATABASE_URL);
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
let server: GrpcServer;
let client: Client<typeof Principals>;

beforeAll(async () => {
  const started = await startTestClient(Principals, (r) => registerPrincipals(r, pool));
  server = started.server;
  client = started.client;
});

afterAll(async () => {
  await server.close();
  await pool.end();
});

// Skipped without DATABASE_URL: these tests need a migrated Postgres.
describe.skipIf(!hasDb)('Principals (requires DATABASE_URL)', () => {
  const userA = unique();
  const userB = unique();
  const agentA = unique();
  const agentB = unique();
  const handleA = handleName();

  beforeAll(async () => {
    for (const [user, agent] of [
      [userA, agentA],
      [userB, agentB],
    ] as const) {
      await withUserContext(pool, user, async (c) => {
        await c.query('INSERT INTO registry."user" (id, username) VALUES ($1, $2)', [user, user]);
        await c.query(
          'INSERT INTO registry.agent (id, owner_id, status, active_definition_version) VALUES ($1, $2, $3, $4)',
          [agent, user, 'active', 3],
        );
      });
    }
    await withUserContext(pool, userA, (c) =>
      c.query(
        'INSERT INTO policy."grant" (agent_id, tool_id, mode, limits, user_id) VALUES ($1, $2, $3, $4, $5)',
        [agentA, 'tool-x', 'approve', JSON.stringify({ max: 2 }), userA],
      ),
    );
    await withUserContext(pool, userA, async (c) => {
      await claimHandle(c, handleA, agentA, userA);
      await c.query('UPDATE registry.agent SET handle = $2 WHERE id = $1', [agentA, handleA]);
    });
  });

  afterAll(async () => {
    // By owner, not by id: tests below add more agents (and grants) to userA.
    const ownAgents = 'SELECT id FROM registry.agent WHERE owner_id = $1';
    for (const user of [userA, userB]) {
      await withUserContext(pool, user, async (c) => {
        await c.query(`DELETE FROM policy."grant" WHERE agent_id IN (${ownAgents})`, [user]);
        await c.query(`DELETE FROM registry.handle WHERE agent_id IN (${ownAgents})`, [user]);
        await c.query('DELETE FROM registry.agent WHERE owner_id = $1', [user]);
        await c.query('DELETE FROM registry."user" WHERE id = $1', [user]);
      });
    }
  });

  it('returns an owned agent principal', async () => {
    const res = await client.getAgentPrincipal({ userId: userA, agentId: agentA });
    expect(res.agentId).toBe(agentA);
    expect(res.userId).toBe(userA);
    expect(res.handle).toBe(handleA);
    expect(res.status).toBe('active');
    expect(res.activeDefinitionVersion).toBe('3');
    expect(res.canDelegateTo).toEqual([]);
  });

  it('returns the new handle after a rename', async () => {
    const agent = unique();
    const oldHandle = handleName();
    const newHandle = handleName();
    await withUserContext(pool, userA, async (c) => {
      await c.query(
        "INSERT INTO registry.agent (id, owner_id, status, active_definition_version) VALUES ($1, $2, 'active', 1)",
        [agent, userA],
      );
      await claimHandle(c, oldHandle, agent, userA);
      await c.query('UPDATE registry.agent SET handle = $2 WHERE id = $1', [agent, oldHandle]);
    });
    const before = await client.getAgentPrincipal({ userId: userA, agentId: agent });
    expect(before.handle).toBe(oldHandle);
    await withUserContext(pool, userA, (c) =>
      renameHandle(c, { id: agent, owner_id: userA, handle: oldHandle }, newHandle),
    );
    const after = await client.getAgentPrincipal({ userId: userA, agentId: agent });
    expect(after.handle).toBe(newHandle);
  });

  it('fills canDelegateTo from the ACTIVE definition only', async () => {
    // Definition rows are undeletable (0011), so this uses its own user and agent and leaves them.
    const owner = unique();
    const lead = unique();
    const mate = unique();
    await withUserContext(pool, owner, async (c) => {
      await c.query('INSERT INTO registry."user" (id, username) VALUES ($1, $2)', [owner, owner]);
      await c.query(
        'INSERT INTO registry.agent (id, owner_id, status, active_definition_version) VALUES ($1, $2, $3, 1)',
        [lead, owner, 'active'],
      );
      const insert =
        'INSERT INTO registry.agent_definition (agent_id, version, spec) VALUES ($1, $2, $3)';
      await c.query(insert, [
        lead,
        1,
        JSON.stringify({ collaboration: { can_delegate_to: [mate] } }),
      ]);
      await c.query(insert, [lead, 2, JSON.stringify({ collaboration: { can_delegate_to: [] } })]);
    });
    const res = await client.getAgentPrincipal({ userId: owner, agentId: lead });
    expect(res.canDelegateTo).toEqual([mate]);
  });

  it('returns NotFound for another user agent', async () => {
    const err = await client
      .getAgentPrincipal({ userId: userA, agentId: agentB })
      .catch((e: unknown) => e);
    expect(ConnectError.from(err).code).toBe(Code.NotFound);
  });

  it('lists grants with JSON limits', async () => {
    const res = await client.listGrants({ userId: userA, agentId: agentA });
    expect(res.grants).toHaveLength(1);
    const [grant] = res.grants;
    expect(grant?.toolId).toBe('tool-x');
    expect(grant?.mode).toBe(GrantMode.APPROVE);
    expect(JSON.parse(new TextDecoder().decode(grant?.limitsJson))).toEqual({ max: 2 });
  });

  it('tells a legacy grant (no list) from one with a list, empty included', async () => {
    const agent = unique();
    await withUserContext(pool, userA, async (c) => {
      await c.query(
        "INSERT INTO registry.agent (id, owner_id, status, active_definition_version) VALUES ($1, $2, 'active', 1)",
        [agent, userA],
      );
      for (const [tool, actions] of [
        ['legacy', null],
        ['none', []],
        ['some', ['b', 'a']],
      ] as const) {
        await c.query(
          `INSERT INTO policy."grant" (agent_id, tool_id, mode, user_id, actions)
           VALUES ($1, $2, 'allow', $3, $4)`,
          [agent, tool, userA, actions],
        );
      }
    });
    const res = await client.listGrants({ userId: userA, agentId: agent });
    const byTool = Object.fromEntries(res.grants.map((g) => [g.toolId, g]));
    expect([byTool.legacy?.hasActions, byTool.legacy?.actions]).toEqual([false, []]);
    expect([byTool.none?.hasActions, byTool.none?.actions]).toEqual([true, []]);
    expect([byTool.some?.hasActions, byTool.some?.actions]).toEqual([true, ['b', 'a']]);
  });
});
