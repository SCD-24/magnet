/**
 * rankedItems over real Postgres, as memory-engine's own roles. Every test runs in one transaction
 * that takes the migration lock first and is rolled back (inTx of retrieval-harness.ts).
 * Skipped without DATABASE_URL.
 */
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MAX_MEMORY_ITEMS } from '../context.js';
import { MAX_VISIBLE_ITEMS, rankedItems } from './context-rank.js';
import {
  asTenant,
  createEngineRole,
  ENGINE_ROLE,
  hasDb,
  inTx,
  openPool,
  seedChunk,
  unique,
} from './retrieval-harness.js';

const BASE = Date.parse('2026-01-01T00:00:00Z');
const MODEL = 'provider:model';

interface ItemSeed {
  name: string;
  /** Seconds after BASE of updated_at. */
  at: number;
  id?: string;
  scope?: string;
  agent?: string | null;
  trust?: string;
  /** The text of the item's one index chunk; no chunk when unset. */
  chunk?: string;
  vector?: number[];
  model?: string;
}

/** Inserts a memory item named `name` and, with `chunk`, its one index chunk. */
async function item(c: pg.PoolClient, user: string, seed: ItemSeed): Promise<string> {
  const id = seed.id ?? unique();
  const [scope, agent, trust] = [seed.scope ?? 'team', seed.agent ?? null, seed.trust ?? 'trusted'];
  await c.query(
    `INSERT INTO memory.memory_item (id, scope, agent_id, trust, content, user_id, kind, confidence, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, 'fact', 1, $7)`,
    [id, scope, agent, trust, seed.name, user, new Date(BASE + seed.at * 1000)],
  );
  if (seed.chunk === undefined) return id;
  await seedChunk(c, user, {
    source: 'memory',
    sourceId: id,
    content: seed.chunk,
    scope,
    agent,
    trust,
    ...(seed.vector ? { vector: seed.vector, model: seed.model ?? MODEL } : {}),
  });
  return id;
}

describe.skipIf(!hasDb)('rankedItems (requires DATABASE_URL)', () => {
  let pool: pg.Pool;
  beforeAll(() => {
    pool = openPool();
  });
  afterAll(async () => {
    await pool.end();
  });

  /** Seeds as the test role, then runs `fn` as memory-engine's roles for the same user. */
  const world = (
    seed: (c: pg.PoolClient, user: string, agent: string) => Promise<void>,
    fn: (c: pg.PoolClient, agent: string) => Promise<void>,
  ): Promise<void> => {
    const [user, agent] = [unique(), unique()];
    return inTx(pool, user, async (c) => {
      await createEngineRole(c);
      await seed(c, user, agent);
      await c.query(`SET LOCAL ROLE ${ENGINE_ROLE}`);
      await asTenant(c, user);
      await fn(c, agent);
    });
  };

  const names = (items: { content: string | null }[]): (string | null)[] =>
    items.map((i) => i.content);

  it('puts a matching older item first; recency fills the rest, at most 20', async () => {
    await world(
      async (c, user) => {
        await item(c, user, { name: 'old', at: 0, chunk: 'the lighthouse keeper' });
        for (let i = 1; i <= MAX_MEMORY_ITEMS; i++) {
          await item(c, user, { name: `new${i}`, at: i, chunk: `unrelated note ${i}` });
        }
      },
      async (c, agent) => {
        const got = names(await rankedItems(c, agent, 'Where is the LIGHTHOUSE?'));
        const newest = Array.from({ length: MAX_MEMORY_ITEMS - 1 }, (_, i) => `new${20 - i}`);
        expect(got).toEqual(['old', ...newest]);
      },
    );
  });

  it('never returns an untrusted item or another agent private item, even when they match', async () => {
    await world(
      async (c, user, agent) => {
        await item(c, user, { name: 'team', at: 0 });
        await item(c, user, { name: 'own', at: 1, scope: 'private', agent, chunk: 'harbour' });
        const peer = { scope: 'private', agent: unique(), chunk: 'harbour' };
        await item(c, user, { name: 'peer', at: 2, ...peer });
        await item(c, user, { name: 'untrusted', at: 3, trust: 'untrusted', chunk: 'harbour' });
        await item(c, user, { name: 'profile', at: 4, scope: 'profile' });
      },
      async (c, agent) => {
        expect(names(await rankedItems(c, agent, 'harbour'))).toEqual(['own', 'profile', 'team']);
      },
    );
  });

  it('orders by fused score, then updated_at, then id', async () => {
    const [low, high] = ['0' + '1'.repeat(25), '0' + '2'.repeat(25)];
    await world(
      async (c, user) => {
        await item(c, user, { name: 'tieHigh', at: 5, id: high });
        await item(c, user, { name: 'tieLow', at: 5, id: low });
        await item(c, user, { name: 'newest', at: 9 });
        await item(c, user, { name: 'keyword', at: 1, chunk: 'harbour' });
        await item(c, user, { name: 'both', at: 0, chunk: 'harbour', vector: [1, 0] });
      },
      async (c, agent) => {
        const got = await rankedItems(c, agent, 'harbour', { model: MODEL, vector: [1, 0] });
        expect(names(got)).toEqual(['both', 'keyword', 'newest', 'tieLow', 'tieHigh']);
      },
    );
  });

  it('the vector leg reads only vectors of the query model and dimension', async () => {
    await world(
      async (c, user) => {
        await item(c, user, { name: 'other', at: 3, chunk: 'x', vector: [1, 0], model: 'a:b' });
        await item(c, user, { name: 'wide', at: 2, chunk: 'x', vector: [1, 0, 0] });
        await item(c, user, { name: 'near', at: 0, chunk: 'x', vector: [0, 1] });
      },
      async (c, agent) => {
        const got = await rankedItems(c, agent, 'nothing matches', {
          model: MODEL,
          vector: [1, 0],
        });
        expect(names(got)).toEqual(['near', 'other', 'wide']);
      },
    );
  });

  it('a query without terms keeps recency order', async () => {
    await world(
      async (c, user) => {
        await item(c, user, { name: 'older', at: 0, chunk: 'a' });
        await item(c, user, { name: 'newer', at: 1 });
      },
      async (c, agent) => {
        expect(names(await rankedItems(c, agent, 'a ! ?'))).toEqual(['newer', 'older']);
      },
    );
  });

  it(`ranks only the newest ${MAX_VISIBLE_ITEMS} visible items`, async () => {
    await world(
      async (c, user) => {
        await item(c, user, { name: 'oldest', at: 0, chunk: 'harbour' });
        await c.query(
          `INSERT INTO memory.memory_item (id, scope, trust, content, user_id, kind, confidence, updated_at)
           SELECT '0' || lpad(n::text, 25, '0'), 'team', 'trusted', 'filler', $1, 'fact', 1,
             $2::timestamptz + n * interval '1 second'
           FROM generate_series(1, $3::int) AS n`,
          [user, new Date(BASE), MAX_VISIBLE_ITEMS],
        );
      },
      async (c, agent) => {
        const got = names(await rankedItems(c, agent, 'harbour'));
        expect(got).toHaveLength(MAX_MEMORY_ITEMS);
        expect(got).not.toContain('oldest');
      },
    );
  });
});
