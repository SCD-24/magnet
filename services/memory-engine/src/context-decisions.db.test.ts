import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createContextValues } from '@connectrpc/connect';
import type { HandlerContext } from '@connectrpc/connect';
import { withUserContext } from '@magnet/db';
import { peerSpiffeId, spiffeId } from '@magnet/service-kit';
import { createContextHandlers } from './context.js';
import { dbUrl, hasDb, openPool, unique } from './retrieval/retrieval-harness.js';

const ctx = {
  values: createContextValues().set(peerSpiffeId, spiffeId('agent-runtime')),
} as HandlerContext;

describe.skipIf(!hasDb)('BuildContext decision records (requires DATABASE_URL)', () => {
  const [userA, userB, agentA, agentA2, agentB, thread, otherThread] = Array.from(
    { length: 7 },
    unique,
  );
  let admin: pg.Pool;
  let engine: pg.Pool;

  const reader = (user: string, agent: string, threadId = thread) =>
    createContextHandlers(engine).buildContext(
      { userId: user, agentId: agent, threadId, maxTurns: 0, query: '' },
      ctx,
    );

  async function put(
    user: string,
    row: { agent: string | null; text: string; taint?: string[]; thread?: string },
  ) {
    const role = row.agent === null ? 'runtime_owner' : 'agent_worker_decision';
    const cols = row.agent === null ? ', source' : '';
    const marks = row.agent === null ? ", 'user'" : '';
    await withUserContext(admin, user, async (c) => {
      await c.query('SET LOCAL ROLE ' + role);
      await c.query(
        'INSERT INTO runtime.decision_record (id, user_id, thread_id, agent_id, text, taint' +
          cols +
          ') VALUES ($1, $2, $3, $4, $5, $6' +
          marks +
          ')',
        [unique(), user, row.thread ?? thread, row.agent, row.text, row.taint ?? []],
      );
    });
  }

  beforeAll(async () => {
    admin = openPool();
    engine = new pg.Pool({ connectionString: dbUrl });
    engine.on('connect', (c) => void c.query('SET ROLE memory_engine_reader'));
    await admin.query('GRANT USAGE ON SCHEMA registry TO runtime_owner');
    await admin.query('GRANT SELECT (id, owner_id) ON registry.agent TO runtime_owner');
    for (const [user, agents] of [
      [userA, [agentA, agentA2]],
      [userB, [agentB]],
    ] as const) {
      await withUserContext(admin, user, async (c) => {
        await c.query('INSERT INTO registry."user" (id, username) VALUES ($1, $2)', [user, user]);
        for (const id of agents) {
          await c.query(
            `INSERT INTO registry.agent (id, owner_id, status) VALUES ($1, $2, 'active')`,
            [id, user],
          );
        }
      });
    }
    await put(userA, { agent: agentA, text: 'first', taint: ['web'] });
    await put(userA, { agent: agentA, text: 'second' });
    await put(userA, { agent: agentA2, text: 'peer' });
    await put(userA, { agent: null, text: 'from the user' });
    await put(userA, { agent: agentA, text: 'elsewhere', thread: otherThread });
    await put(userB, { agent: agentB, text: 'b secret' });
  });

  afterAll(async () => {
    for (const user of [userA, userB]) {
      await withUserContext(admin, user, async (c) => {
        await c.query('DELETE FROM registry.agent WHERE owner_id = $1', [user]);
        await c.query('DELETE FROM registry."user" WHERE id = $1', [user]);
      });
    }
    await admin.query('REVOKE SELECT (id, owner_id) ON registry.agent FROM runtime_owner');
    await admin.query('REVOKE USAGE ON SCHEMA registry FROM runtime_owner');
    await engine.end();
    await admin.end();
  });

  it("returns the agent's own records and the user's, in order, with their labels", async () => {
    const res = await reader(userA, agentA);
    expect(res.decisions.map((d) => [d.text, d.taint, d.source])).toEqual([
      ['first', ['web'], 'agent'],
      ['second', [], 'agent'],
      ['from the user', [], 'user'],
    ]);
  });

  it("never returns another agent's records of the same thread", async () => {
    const res = await reader(userA, agentA2);
    expect(res.decisions.map((d) => d.text)).toEqual(['peer', 'from the user']);
  });

  it('returns only the records of the requested thread', async () => {
    const res = await reader(userA, agentA, otherThread);
    expect(res.decisions.map((d) => d.text)).toEqual(['elsewhere']);
  });

  it("returns nothing for another user's thread", async () => {
    for (const [user, agent] of [
      [userB, agentB],
      [userB, agentA],
    ] as const) {
      const res = await reader(user, agent);
      expect(res.decisions.map((d) => d.text)).toEqual(agent === agentB ? ['b secret'] : []);
    }
    expect((await reader(userB, agentB, otherThread)).decisions).toEqual([]);
  });
});
