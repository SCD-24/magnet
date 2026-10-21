import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Code, ConnectError, createClient } from '@connectrpc/connect';
import type { Client } from '@connectrpc/connect';
import { createGrpcTransport } from '@connectrpc/connect-node';
import { MemoryContext } from '@magnet/guard-proto';
import { createLogger, startGrpcServer } from '@magnet/service-kit';
import type { GrpcServer } from '@magnet/service-kit';
import { withUserContext } from '@magnet/db';
import pg from 'pg';
import { registerContext } from './context.js';

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const TAIL_LEN = 25;
const BASE = Date.parse('2026-01-01T00:00:00Z');
const unique = (): string =>
  '0' + Array.from({ length: TAIL_LEN }, () => CROCKFORD[Math.floor(Math.random() * 32)]).join('');

const hasDb = Boolean(process.env.DATABASE_URL);
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
let server: GrpcServer;
let client: Client<typeof MemoryContext>;

beforeAll(async () => {
  server = await startGrpcServer({
    service: 'memory-engine-test',
    port: 0,
    host: '127.0.0.1',
    logger: createLogger('memory-engine-test', 'silent'),
    routes: (r) => registerContext(r, pool),
  });
  const baseUrl = `http://127.0.0.1:${server.port}`;
  client = createClient(MemoryContext, createGrpcTransport({ baseUrl }));
});

afterAll(async () => {
  await server.close();
  await pool.end();
});

describe('BuildContext validation', () => {
  it.each(['userId', 'agentId', 'threadId'] as const)('rejects invalid %s', async (field) => {
    const req = { userId: unique(), agentId: unique(), threadId: unique(), [field]: 'bad' };
    const err = await client.buildContext(req).catch((e: unknown) => e);
    expect(ConnectError.from(err).code).toBe(Code.InvalidArgument);
  });
});

describe('Q4: BuildContext system user id', () => {
  it('rejects the all-zero user id as InvalidArgument', async () => {
    const req = { userId: '0'.repeat(26), agentId: unique(), threadId: unique() };
    const err = await client.buildContext(req).catch((e: unknown) => e);
    expect(ConnectError.from(err).code).toBe(Code.InvalidArgument);
  });
});

// Skipped without DATABASE_URL: these tests need a migrated Postgres.
describe.skipIf(!hasDb)('BuildContext (requires DATABASE_URL)', () => {
  const userA = unique();
  const userB = unique();
  const agentA = unique();
  const agentOther = unique();
  const thread = unique();
  const itemIds = [unique(), unique(), unique(), unique()];

  async function turn(user: string, i: number, text: string): Promise<void> {
    await withUserContext(pool, user, (c) =>
      c.query(
        `INSERT INTO history.interaction_turn (id, user_id, thread_id, agent_id, role, content, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [unique(), user, thread, agentA, i % 2 ? 'agent' : 'user', text, new Date(BASE + i * 1000)],
      ),
    );
  }

  async function item(id: string, user: string, scope: string, agent: string | null, text: string) {
    await withUserContext(pool, user, (c) =>
      c.query(
        `INSERT INTO memory.memory_item (id, scope, agent_id, trust, content, user_id, kind, confidence, updated_at)
         VALUES ($1, $2, $3, 'trusted', $4, $5, 'fact', 1, now())`,
        [id, scope, agent, text, user],
      ),
    );
  }

  beforeAll(async () => {
    for (let i = 0; i < 3; i++) await turn(userA, i, `a${i}`);
    await turn(userB, 5, 'b-secret');
    await item(itemIds[0] as string, userA, 'team', null, 'team-a');
    await item(itemIds[1] as string, userA, 'private', agentA, 'mine');
    await item(itemIds[2] as string, userA, 'private', agentOther, 'theirs');
    await item(itemIds[3] as string, userB, 'team', null, 'team-b');
  });

  afterAll(async () => {
    for (const user of [userA, userB]) {
      await withUserContext(pool, user, async (c) => {
        await c.query('DELETE FROM history.interaction_turn WHERE thread_id = $1', [thread]);
        await c.query('DELETE FROM memory.memory_item WHERE id = ANY($1)', [itemIds]);
      });
    }
  });

  it('returns turns chronologically and honours max_turns', async () => {
    const all = await client.buildContext({ userId: userA, agentId: agentA, threadId: thread });
    expect(all.turns.map((t) => t.text)).toEqual(['a0', 'a1', 'a2']);
    const last = await client.buildContext({
      userId: userA,
      agentId: agentA,
      threadId: thread,
      maxTurns: 2,
    });
    expect(last.turns.map((t) => t.text)).toEqual(['a1', 'a2']);
  });

  it('excludes other tenants and other agents private items', async () => {
    const res = await client.buildContext({ userId: userA, agentId: agentA, threadId: thread });
    expect(res.memoryItems.map((i) => i.content).sort()).toEqual(['mine', 'team-a']);
    const other = await client.buildContext({ userId: userB, agentId: agentA, threadId: thread });
    expect(other.turns.map((t) => t.text)).toEqual(['b-secret']);
    expect(other.memoryItems.map((i) => i.content)).toEqual(['team-b']);
  });
});
