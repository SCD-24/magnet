/**
 * search and callerScope over real Postgres, as memory-engine's own roles. Every test runs in one
 * transaction that takes the migration lock first and is rolled back (inTx of
 * retrieval-harness.ts), over the two-user world of seedWorld. Skipped without DATABASE_URL.
 */
import { readFileSync } from 'node:fs';
import { Code, ConnectError } from '@connectrpc/connect';
import { FUSION_K, SearchInput } from '@magnet/api-contract/retrieval';
import type { RetrievalSource } from '@magnet/api-contract/retrieval';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  asTenant,
  createEngineRole,
  ENGINE_ROLE,
  hasDb,
  inTx,
  openPool,
  seedChunk,
  seedWorld,
  unique,
} from './retrieval-harness.js';
import type { ChunkSeed, World } from './retrieval-harness.js';
import { callerScope, scopeSql, trustedOnly } from './scope.js';
import { MAX_HITS_PER_SOURCE, search } from './search.js';
import type { Hit, SearchQuery } from './search.js';

interface TaintCase {
  name: string;
  sources?: unknown;
  outside: boolean;
}
const TAINT_CASES = JSON.parse(
  readFileSync(
    new URL('../../../../packages/api-contract/src/retrieval-taint.vectors.json', import.meta.url),
    'utf8',
  ),
) as TaintCase[];

const MODEL = 'provider:model';
/** Every skill key of the world, of either user: more than any caller's own list holds. */
const ALL_KEYS = ['open-skill', 'own-skill', 'peer-skill', 'off-skill', 'other-skill'];
const NEVER = ['peerMemory', 'untrustedMemory', 'peerTurn', 'peerSkill'];
const OTHER_USER = ['otherMemory', 'otherTurn', 'otherSkill'];
const MEMORY = ['ownMemory', 'teamMemory'];
const TURNS = ['elsewhereTurn', 'taintedTurn', 'threadTurn'];
const SOURCE_SETS: RetrievalSource[][] = [
  ['memory'],
  ['history'],
  ['skills'],
  ['memory', 'history'],
  ['memory', 'skills'],
  ['history', 'skills'],
  ['memory', 'history', 'skills', 'files'],
];

/** The seeded rows a result holds, by name (a row's content is `harbour <name>`), sorted. */
const names = (hits: Hit[]): string[] => hits.map((h) => h.snippet.split(' ')[1] ?? '').sort();
/** The same, in result order. */
const ordered = (hits: Hit[]): string[] => hits.map((h) => h.snippet.split(' ')[1] ?? '');

describe.skipIf(!hasDb)('search under the scope rule (requires DATABASE_URL)', () => {
  let pool: pg.Pool;
  beforeAll(() => {
    pool = openPool();
  });
  afterAll(async () => {
    await pool.end();
  });

  /** Seeds the world, switches to memory-engine's roles and runs `fn` as the first user. */
  const world = (fn: (c: pg.PoolClient, w: World) => Promise<void>): Promise<void> =>
    inTx(pool, unique(), async (c) => {
      await createEngineRole(c);
      const w = await seedWorld(c);
      await c.query(`SET LOCAL ROLE ${ENGINE_ROLE}`);
      await asTenant(c, w.user);
      await fn(c, w);
    });

  /** A search of the world's agent in the world's thread; `harbour` matches every seeded row. */
  const query = (w: World, over: Partial<SearchQuery> = {}): SearchQuery => ({
    agentId: w.agent,
    threadId: w.thread,
    query: 'harbour',
    sources: ['memory', 'history', 'skills'],
    limit: 20,
    onlyRefs: ALL_KEYS,
    sharedAllowed: true,
    attachments: [],
    ...over,
  });

  /** A memory chunk with its own content, seeded under the roles of the test. */
  const plant = (c: pg.PoolClient, w: World, seed: Partial<ChunkSeed>): Promise<string> =>
    seedChunk(c, w.user, { source: 'memory', ...seed });

  it('never returns a row outside the scope rule or of another user, for any source set', async () => {
    await world(async (c, w) => {
      for (const sources of SOURCE_SETS) {
        const found = names(await search(c, query(w, { sources })));
        expect(found.filter((n) => [...NEVER, ...OTHER_USER].includes(n))).toEqual([]);
        expect(found.length).toBeGreaterThan(0);
      }
      // The other user's rows carry this agent and this thread: only their user differs.
      await asTenant(c, w.other);
      expect(names(await search(c, query(w)))).toEqual([...OTHER_USER].sort());
    });
  });

  it('returns the shared and own memory, the turns of the thread and of the agent, and the listed skills', async () => {
    await world(async (c, w) => {
      const hits = await search(c, query(w));
      expect(names(hits)).toEqual(
        [...MEMORY, ...TURNS, 'offSkill', 'openSkill', 'ownSkill'].sort(),
      );
      const byName = new Map(hits.map((h) => [h.snippet.split(' ')[1], h]));
      expect(byName.get('teamMemory')).toEqual({
        source: 'memory',
        title: 't',
        snippet: 'harbour teamMemory',
        ref: w.refs['teamMemory'],
        at: '2026-01-01T00:00:00.000Z',
        taint: [],
        score: expect.any(Number) as number,
      });
      // A turn of the calling thread another agent wrote, and one this agent wrote elsewhere.
      expect(byName.get('threadTurn')).toMatchObject({
        source: 'history',
        ref: w.refs['threadTurn'],
      });
      expect(w.refs['threadTurn']).toMatch(new RegExp(`^${w.thread}/[0-9A-Z]{26}$`));
      expect(byName.get('elsewhereTurn')?.ref).toBe(w.refs['elsewhereTurn']);
      expect(byName.get('taintedTurn')?.taint).toEqual(['web']);
      expect(byName.get('openSkill')).toMatchObject({ source: 'skills', ref: 'open-skill' });
    });
  });

  it('finds by any term in a keyword-only search, and nothing without a matching term', async () => {
    await world(async (c, w) => {
      const any = await search(c, query(w, { query: 'Zebra, teamMemory? (quokka)' }));
      expect(names(any)).toEqual(['teamMemory']);
      expect(await search(c, query(w, { query: 'zebra quokka' }))).toEqual([]);
      expect(await search(c, query(w, { query: '!!! ?' }))).toEqual([]);
      // A vector without a model, or a model without a vector, stays keyword-only.
      expect(names(await search(c, query(w, { query: 'ownMemory' }), [1, 0]))).toEqual([
        'ownMemory',
      ]);
    });
  });

  it('puts a hit of both legs first and ignores vectors of another model or dimension', async () => {
    await world(async (c, w) => {
      await plant(c, w, { content: 'lighthouse keyword lighthouse' });
      await plant(c, w, { content: 'lighthouse both', vector: [1, 0], model: MODEL });
      await plant(c, w, { content: 'quiet vector', vector: [0.6, 0.8], model: MODEL });
      await plant(c, w, { content: 'far oldmodel', vector: [1, 0], model: 'provider:old' });
      await plant(c, w, { content: 'far dimension', vector: [1, 0, 0], model: MODEL });
      const req = query(w, { query: 'lighthouse', embeddingModel: MODEL });
      const fused = await search(c, req, [1, 0]);
      expect(ordered(fused)[0]).toBe('both');
      expect(names(fused)).toEqual(['both', 'keyword', 'vector']);
      expect(fused[0]?.score).toBeCloseTo(1 / (FUSION_K + 1) + 1 / (FUSION_K + 2));
      expect(names(await search(c, req))).toEqual(['both', 'keyword']);
      // The vector leg carries the scope rule too: a private row of the other agent stays out.
      const hidden = { scope: 'private', agent: w.peer, vector: [1, 0], model: MODEL };
      await plant(c, w, { content: 'hidden vector', ...hidden });
      expect(names(await search(c, req, [1, 0]))).toEqual(['both', 'keyword', 'vector']);
    });
  });

  it('breaks ties by recency, keeps at most two hits per source item and cuts to the limit', async () => {
    await world(async (c, w) => {
      await plant(c, w, { content: 'tide older', at: '2026-01-01T00:00:00Z' });
      await plant(c, w, { content: 'tide newer', at: '2026-03-01T00:00:00Z' });
      await plant(c, w, { content: 'tide middle', at: '2026-02-01T00:00:00Z' });
      expect(ordered(await search(c, query(w, { query: 'tide' })))).toEqual([
        'newer',
        'middle',
        'older',
      ]);
      // One hit per leg at the same rank ties on score: the newer one comes first.
      const at = '2026-04-01T00:00:00Z';
      await plant(c, w, { content: 'reef keywordleg' });
      await plant(c, w, { content: 'coral vectorleg', at, vector: [1, 0], model: MODEL });
      const tie = await search(c, query(w, { query: 'reef', embeddingModel: MODEL }), [1, 0]);
      expect(ordered(tie)).toEqual(['vectorleg', 'keywordleg']);
      expect(tie[0]?.score).toBe(tie[1]?.score);
      const sourceId = unique();
      for (const chunkNo of [0, 1, 2]) {
        await plant(c, w, { sourceId, chunkNo, content: `anchor chunk${String(chunkNo)}` });
      }
      const capped = await search(c, query(w, { query: 'anchor' }));
      expect(capped.map((h) => h.ref)).toEqual(Array(MAX_HITS_PER_SOURCE).fill(sourceId));
      expect(await search(c, query(w, { limit: 3 }))).toHaveLength(3);
    });
  });

  it('returns a skill only when its key is in only_refs, and none without that list', async () => {
    await world(async (c, w) => {
      const skills = (onlyRefs: string[], sources: RetrievalSource[] = ['skills']) =>
        search(c, query(w, { sources, onlyRefs })).then(names);
      // off-skill is in the index with scope all_agents; the caller's list leaves it out.
      expect(await skills(['open-skill', 'own-skill'])).toEqual(['openSkill', 'ownSkill']);
      expect(await skills(['off-skill'])).toEqual(['offSkill']);
      // Naming a key does not widen the scope: another agent's skill, another user's skill.
      expect(await skills(['peer-skill', 'other-skill'])).toEqual([]);
      expect(await skills([])).toEqual([]);
      expect(await skills([], ['memory', 'skills'])).toEqual(MEMORY);
      expect(await skills([], ['memory', 'history', 'skills'])).toEqual(
        [...MEMORY, ...TURNS].sort(),
      );
    });
  });

  it("gives a sub-agent its parent's memory and history and only its frozen skill list", async () => {
    await world(async (c, w) => {
      const files = { sharedAllowed: true, attachments: [] };
      expect(await callerScope(c, w.task)).toEqual({ agentId: w.agent, subAgent: false, ...files });
      const sub = await callerScope(c, w.subTask);
      expect(sub).toEqual({ agentId: w.agent, subAgent: true, ...files });
      const hits = await search(c, query(w, { agentId: sub.agentId, onlyRefs: ['own-skill'] }));
      expect(names(hits)).toEqual([...MEMORY, ...TURNS, 'ownSkill'].sort());
      for (const task of [w.otherTask, unique()]) {
        const error = await callerScope(c, task).catch((e: unknown) => ConnectError.from(e));
        expect(error).toMatchObject({ code: Code.NotFound, rawMessage: 'task_unknown' });
      }
    });
  });

  it('returns no tainted row to a trusted-only search, even one planted as trusted', async () => {
    await world(async (c, w) => {
      await plant(c, w, { content: 'harbour planted', trust: 'trusted', taint: ['web'] });
      const trusted = await search(c, query(w, { sources: ['memory', 'skills'] }));
      expect(names(trusted)).toEqual([...MEMORY, 'offSkill', 'openSkill', 'ownSkill'].sort());
      expect(trusted.filter((h) => h.taint.length > 0)).toEqual([]);
      const outside = await search(c, query(w, { sources: ['memory', 'history'] }));
      expect(names(outside)).toEqual([...MEMORY, ...TURNS, 'planted'].sort());
      expect(outside.find((h) => h.snippet === 'harbour planted')?.taint).toEqual(['web']);
    });
  });

  it('agrees with every shared taint case on what is a trusted-only search', async () => {
    await world(async (c, w) => {
      await plant(c, w, { content: 'harbour planted', trust: 'trusted', taint: ['web'] });
      for (const { name, sources, outside } of TAINT_CASES) {
        expect(trustedOnly(sources), name).toBe(!outside);
        const valid = SearchInput.shape.sources.safeParse(sources);
        // A sources value the contract refuses never reaches a query.
        if (!valid.success) continue;
        expect(scopeSql(valid.data, true).startsWith("trust = 'trusted' AND taint = '{}'")).toBe(
          !outside,
        );
        const hits = await search(c, query(w, { sources: valid.data }));
        const searched = valid.data.some((s) => s !== 'files');
        expect(
          hits.some((h) => h.taint.length > 0),
          name,
        ).toBe(outside && searched);
      }
      expect(TAINT_CASES.some((t) => t.outside) && TAINT_CASES.some((t) => !t.outside)).toBe(true);
    });
  });
});
