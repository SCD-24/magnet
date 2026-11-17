import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { withUserContext } from '@magnet/db';
import type { Logger } from '@magnet/service-kit';
import type pg from 'pg';
import type { ContextDeps } from './context.js';
import { startContextHarness, unique } from './context-harness.js';
import type { ContextHarness } from './context-harness.js';
import { asTenant, cleanup, MIGRATION_LOCK_KEY, seedChunk } from './retrieval/retrieval-harness.js';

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

interface Extra {
  scope?: string;
  agent?: string;
  trust?: string;
  chunk?: string;
}

// Skipped without DATABASE_URL: these tests need a migrated Postgres.
describe.skipIf(!hasDb)('BuildContext with the retrieval flag (requires DATABASE_URL)', () => {
  const SETTINGS = { intervalMs: 0, embeddingModel: undefined, gatewayUrl: undefined };
  const warn = vi.fn();
  const logger = { warn, info: vi.fn(), error: vi.fn() } as unknown as Logger;
  const on: ContextDeps = {
    retrieval: { enabled: true, ...SETTINGS },
    embedder: undefined,
    logger,
  };
  const failing: ContextDeps = { ...on, rank: () => Promise.reject(new Error('rank down')) };
  const off: ContextDeps = { ...on, retrieval: { enabled: false, ...SETTINGS } };
  const harnesses: Record<'on' | 'failing' | 'off', ContextHarness> = {} as never;
  const [user, agent, thread] = [unique(), unique(), unique()];
  const recency = Array.from({ length: 20 }, (_, i) => `new${20 - i}`);

  /** Commits `fn`'s writes as `user` in a transaction that takes the migration lock first. */
  async function commitAs(fn: (c: pg.PoolClient) => Promise<void>): Promise<void> {
    const c = await h.pool.connect();
    try {
      await c.query('BEGIN');
      await c.query('SELECT pg_advisory_xact_lock($1)', [MIGRATION_LOCK_KEY]);
      await asTenant(c, user);
      await fn(c);
      await c.query('COMMIT');
    } catch (err) {
      await c.query('ROLLBACK');
      throw err;
    } finally {
      c.release();
    }
  }

  /** An item of `user` with updated_at `at` seconds after BASE and, with `chunk`, its chunk. */
  async function ranked(c: pg.PoolClient, name: string, at: number, extra: Extra = {}) {
    const id = unique();
    const [scope, owner, trust] = [
      extra.scope ?? 'team',
      extra.agent ?? null,
      extra.trust ?? 'trusted',
    ];
    await c.query(
      `INSERT INTO memory.memory_item (id, scope, agent_id, trust, content, user_id, kind, confidence, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, 'fact', 1, $7)`,
      [id, scope, owner, trust, name, user, new Date(BASE + at * 1000)],
    );
    if (extra.chunk === undefined) return;
    const seed = { sourceId: id, content: extra.chunk, scope, agent: owner, trust };
    await seedChunk(c, user, { source: 'memory', ...seed });
  }

  const build = (which: keyof typeof harnesses, query = 'Where is the lighthouse?') =>
    harnesses[which].client.buildContext({ userId: user, agentId: agent, threadId: thread, query });
  const contents = (res: { memoryItems: { content: string }[] }): string[] =>
    res.memoryItems.map((i) => i.content);
  const stateRows = (): Promise<number> =>
    withUserContext(h.pool, user, async (c) => {
      const res = await c.query('SELECT 1 FROM memory.index_state WHERE user_id = $1', [user]);
      return res.rows.length;
    });

  beforeAll(async () => {
    harnesses.on = await startContextHarness(on);
    harnesses.failing = await startContextHarness(failing);
    harnesses.off = await startContextHarness(off);
    await commitAs(async (c) => {
      await ranked(c, 'old', 0, { chunk: 'the lighthouse keeper' });
      for (let i = 1; i <= 20; i++) await ranked(c, `new${i}`, i, { chunk: `unrelated ${i}` });
      await ranked(c, 'peer', 30, { scope: 'private', agent: unique(), chunk: 'lighthouse' });
      await ranked(c, 'untrusted', 31, { trust: 'untrusted', chunk: 'lighthouse' });
    });
  });

  afterAll(async () => {
    try {
      await cleanup(h.pool, user);
    } finally {
      for (const harness of Object.values(harnesses)) await harness.close();
    }
  });

  it("flag off: today's recency list whatever the query, retrieval disabled, no state row", async () => {
    const res = await build('off');
    expect(contents(res)).toEqual(recency);
    expect(res.retrievalEnabled).toBe(false);
    expect(await stateRows()).toBe(0);
  });

  it('flag on: the first call creates the state row; an empty query keeps recency', async () => {
    const res = await build('on', '');
    expect(contents(res)).toEqual(recency);
    expect(res.retrievalEnabled).toBe(true);
    expect(await stateRows()).toBe(1);
  });

  it('flag on with a query: a matching older item comes first and the count stays 20', async () => {
    const res = await build('on');
    expect(contents(res)).toEqual(['old', ...recency.slice(0, 19)]);
    expect(contents(res)).not.toContain('peer');
    expect(contents(res)).not.toContain('untrusted');
    expect(res.retrievalEnabled).toBe(true);
  });

  it('a failing ranker falls back to recency and is logged once', async () => {
    warn.mockClear();
    const res = await build('failing');
    expect(contents(res)).toEqual(recency);
    expect(res.retrievalEnabled).toBe(true);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toEqual({
      event: 'memory.context.rank_failed',
      error: 'Error',
    });
  });
});
