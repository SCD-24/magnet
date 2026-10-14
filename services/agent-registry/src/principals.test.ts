import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Code, ConnectError, createClient } from '@connectrpc/connect';
import type { Client } from '@connectrpc/connect';
import { createGrpcTransport } from '@connectrpc/connect-node';
import { GrantMode, Principals } from '@magnet/guard-proto';
import { createLogger, startGrpcServer } from '@magnet/service-kit';
import type { GrpcServer } from '@magnet/service-kit';
import { withUserContext } from '@magnet/db';
import pg from 'pg';
import { registerPrincipals } from './principals.js';

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const TAIL_LEN = 25;
const unique = (): string =>
  '0' + Array.from({ length: TAIL_LEN }, () => CROCKFORD[Math.floor(Math.random() * 32)]).join('');

const hasDb = Boolean(process.env.DATABASE_URL);
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
const logger = createLogger('agent-registry-test', 'silent');
let server: GrpcServer;
let client: Client<typeof Principals>;

beforeAll(async () => {
  server = await startGrpcServer({
    service: 'agent-registry-test',
    port: 0,
    host: '127.0.0.1',
    logger,
    routes: (r) => registerPrincipals(r, pool),
  });
  const baseUrl = `http://127.0.0.1:${server.port}`;
  client = createClient(Principals, createGrpcTransport({ baseUrl }));
});

afterAll(async () => {
  await server.close();
  await pool.end();
});

describe('Principals validation', () => {
  it('rejects invalid ULIDs with InvalidArgument', async () => {
    const err = await client
      .getAgentPrincipal({ userId: 'nope', agentId: unique() })
      .catch((e: unknown) => e);
    expect(ConnectError.from(err).code).toBe(Code.InvalidArgument);
    const err2 = await client
      .listGrants({ userId: unique(), agentId: 'bad' })
      .catch((e: unknown) => e);
    expect(ConnectError.from(err2).code).toBe(Code.InvalidArgument);
  });
});

// Skipped without DATABASE_URL: these tests need a migrated Postgres.
describe.skipIf(!hasDb)('Principals (requires DATABASE_URL)', () => {
  const userA = unique();
  const userB = unique();
  const agentA = unique();
  const agentB = unique();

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
  });

  afterAll(async () => {
    for (const [user, agent] of [
      [userA, agentA],
      [userB, agentB],
    ] as const) {
      await withUserContext(pool, user, async (c) => {
        await c.query('DELETE FROM policy."grant" WHERE agent_id = $1', [agent]);
        await c.query('DELETE FROM registry.agent WHERE id = $1', [agent]);
        await c.query('DELETE FROM registry."user" WHERE id = $1', [user]);
      });
    }
  });

  it('returns an owned agent principal', async () => {
    const res = await client.getAgentPrincipal({ userId: userA, agentId: agentA });
    expect(res.agentId).toBe(agentA);
    expect(res.userId).toBe(userA);
    expect(res.status).toBe('active');
    expect(res.activeDefinitionVersion).toBe('3');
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
});
