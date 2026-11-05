import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { withUserContext } from '@magnet/db';
import { startContextHarness, unique } from './context-harness.js';
import type { ContextHarness } from './context-harness.js';

const BASE = Date.parse('2026-01-01T00:00:00Z');

const hasDb = Boolean(process.env.DATABASE_URL);
let h: ContextHarness;

beforeAll(async () => {
  h = await startContextHarness();
});

afterAll(async () => {
  await h.close();
});

// Skipped without DATABASE_URL: these tests need a migrated Postgres.
describe.skipIf(!hasDb)('BuildContext (requires DATABASE_URL)', () => {
  const pool = (): ContextHarness['pool'] => h.pool;
  const client = (): ContextHarness['client'] => h.client;
  const userA = unique();
  const userB = unique();
  const agentA = unique();
  const agentOther = unique();
  const thread = unique();
  const pairThread = unique();
  const itemIds = [unique(), unique(), unique(), unique()];

  async function turn(user: string, i: number, text: string): Promise<void> {
    await withUserContext(pool(), user, (c) =>
      c.query(
        `INSERT INTO history.interaction_turn (id, user_id, thread_id, agent_id, role, content, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [unique(), user, thread, agentA, i % 2 ? 'agent' : 'user', text, new Date(BASE + i * 1000)],
      ),
    );
  }

  async function item(id: string, user: string, scope: string, agent: string | null, text: string) {
    await withUserContext(pool(), user, (c) =>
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
      await withUserContext(pool(), user, async (c) => {
        await c.query('DELETE FROM history.interaction_turn WHERE thread_id = ANY($1)', [
          [thread, pairThread],
        ]);
        await c.query('DELETE FROM memory.memory_item WHERE id = ANY($1)', [itemIds]);
      });
    }
  });

  it('returns turns chronologically and honours max_turns', async () => {
    const all = await client().buildContext({ userId: userA, agentId: agentA, threadId: thread });
    expect(all.turns.map((t) => t.text)).toEqual(['a0', 'a1', 'a2']);
    const last = await client().buildContext({
      userId: userA,
      agentId: agentA,
      threadId: thread,
      maxTurns: 2,
    });
    expect(last.turns.map((t) => t.text)).toEqual(['a1', 'a2']);
  });

  it('puts the user turn before its agent reply when created_at is equal, whatever the ids', async () => {
    const at = new Date(BASE);
    const rows = [
      ['0' + '0'.repeat(25), 'agent', 'reply'],
      ['0' + 'Z'.repeat(25), 'user', 'question'],
    ];
    for (const [id, role, text] of rows) {
      await withUserContext(pool(), userA, (c) =>
        c.query(
          `INSERT INTO history.interaction_turn (id, user_id, thread_id, agent_id, role, content, created_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7)`,
          [id, userA, pairThread, agentA, role, text, at],
        ),
      );
    }
    const res = await client().buildContext({
      userId: userA,
      agentId: agentA,
      threadId: pairThread,
    });
    expect(res.turns.map((t) => t.text)).toEqual(['question', 'reply']);
  });

  it('a re-read turn keeps its taint and origin; a turn without them reads empty', async () => {
    const provThread = unique();
    const origin = [
      { host: 'a.example', firstSeen: '2026-01-01T00:00:00.000Z', via: 'web__fetch' },
    ];
    const insert = `INSERT INTO history.interaction_turn
      (id, user_id, thread_id, agent_id, role, content, created_at, taint, origin)
      VALUES ($1, $2, $3, $4, 'agent', $5, $6, $7, $8)`;
    await withUserContext(pool(), userA, async (c) => {
      const row = [unique(), userA, provThread, agentA];
      await c.query(insert, [...row, 'tainted', new Date(BASE), ['web'], JSON.stringify(origin)]);
      const old = [unique(), userA, provThread, agentA];
      await c.query(
        `INSERT INTO history.interaction_turn (id, user_id, thread_id, agent_id, role, content, created_at)
         VALUES ($1, $2, $3, $4, 'agent', 'old', $5)`,
        [...old, new Date(BASE + 1000)],
      );
    });
    const res = await client().buildContext({
      userId: userA,
      agentId: agentA,
      threadId: provThread,
    });
    expect(res.turns[0]).toMatchObject({ text: 'tainted', taint: ['web'], origin });
    expect(res.turns[1]).toMatchObject({ text: 'old', taint: [], origin: [] });
    await withUserContext(pool(), userA, (c) =>
      c.query('DELETE FROM history.interaction_turn WHERE thread_id = $1', [provThread]),
    );
  });

  it('excludes other tenants and other agents private items', async () => {
    const res = await client().buildContext({ userId: userA, agentId: agentA, threadId: thread });
    expect(res.memoryItems.map((i) => i.content).sort()).toEqual(['mine', 'team-a']);
    const other = await client().buildContext({ userId: userB, agentId: agentA, threadId: thread });
    expect(other.turns.map((t) => t.text)).toEqual(['b-secret']);
    expect(other.memoryItems.map((i) => i.content)).toEqual(['team-b']);
  });
});
