/**
 * indexOne over real Postgres: queue row, document, chunks. Every test runs in one transaction
 * that takes the migration lock first and is rolled back (inTx of retrieval-harness.ts).
 * Skipped without DATABASE_URL.
 */
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { backfillStep } from './backfill.js';
import { ensureUser } from './index-run.js';
import { indexOne, MAX_ATTEMPTS } from './index-write.js';
import {
  BUILTIN_SKILL,
  chunksOf,
  createEngineRole,
  ENGINE_ROLE,
  hasDb,
  inTx,
  openPool,
  queueOf,
  seedMemory,
  seedSkill,
  unique,
} from './retrieval-harness.js';
import { seedTurn } from './turn-harness.js';
import type { Db, SourceDocument, SourceLoader } from './sources.js';
import { sweep } from './sweep.js';

const QUEUE_SQL = `INSERT INTO memory.index_queue (user_id, source, source_id) VALUES ($1, $2, $3)`;
const LONG_TEXT = Array.from({ length: 600 }, (_, i) => `word${i}`).join(' ');

describe.skipIf(!hasDb)('indexOne (requires DATABASE_URL)', () => {
  let pool: pg.Pool;
  beforeAll(() => {
    pool = openPool();
  });
  afterAll(async () => {
    await pool.end();
  });

  /** A rolled-back transaction of a fresh, indexed user. */
  const indexed = (fn: (c: pg.PoolClient, user: string) => Promise<void>): Promise<void> => {
    const user = unique();
    return inTx(pool, user, async (c) => {
      await ensureUser(c, user);
      await fn(c, user);
    });
  };
  const memory = (sourceId: string) => ({ source: 'memory', sourceId });

  it('turns a queued memory item, turn and custom skill into chunks with their scope, agent, thread, trust and taint', async () => {
    await indexed(async (c, user) => {
      const [agent, thread] = [unique(), unique()];
      const item = await seedMemory(c, user, {
        scope: 'private',
        agent,
        trust: 'untrusted',
        content: 'remember the harbour',
      });
      const turn = await seedTurn(c, user, { thread, agent, content: 'hello', taint: ['web'] });
      await seedSkill(c, user, 'my-skill');
      await seedSkill(c, user, 'agent-skill', agent);
      // The triggers of 0187 queued all four.
      const queued = await queueOf(c, user);
      expect(queued.map((q) => q.source).sort()).toEqual(['memory', 'skill', 'skill', 'turn']);
      for (const q of queued) {
        expect(await indexOne(c, user, { source: q.source, sourceId: q.source_id })).toBe(
          'indexed',
        );
      }
      expect(await queueOf(c, user)).toEqual([]);

      expect(await chunksOf(c, user, item)).toMatchObject([
        { source: 'memory', chunk_no: 0, scope: 'private', agent_id: agent, thread_id: null },
      ]);
      expect((await chunksOf(c, user, item))[0]).toMatchObject({
        trust: 'untrusted',
        taint: ['web'],
        title: 'fact',
        content: 'remember the harbour',
        source_path: null,
      });
      expect(await chunksOf(c, user, turn)).toMatchObject([
        { source: 'turn', scope: 'thread', agent_id: agent, thread_id: thread, title: 'user' },
      ]);
      expect((await chunksOf(c, user, turn))[0]).toMatchObject({
        trust: 'untrusted',
        taint: ['web'],
      });
      expect(await chunksOf(c, user, 'my-skill')).toMatchObject([
        {
          source: 'skill',
          scope: 'all_agents',
          agent_id: null,
          trust: 'trusted',
          taint: [],
          title: 'name of my-skill',
          content: 'my-skill\nname of my-skill\nwhat it is for\nhow to do it',
        },
      ]);
      expect(await chunksOf(c, user, 'agent-skill')).toMatchObject([
        { scope: 'private', agent_id: agent },
      ]);
    });
  });

  it('indexes a turn whose taint_complete is not true as untrusted `web`, whatever its labels', async () => {
    await indexed(async (c, user) => {
      const cases: [string, boolean | null, string[], 'trusted' | 'untrusted', string[]][] = [
        ['complete and clean', true, [], 'trusted', []],
        ['incomplete and clean', false, [], 'untrusted', ['web']],
        ['unknown and clean', null, [], 'untrusted', ['web']],
        ['complete and tainted', true, ['web'], 'untrusted', ['web']],
        ['incomplete and tainted', false, ['web'], 'untrusted', ['web']],
      ];
      for (const [content, taintComplete, taint, trust, want] of cases) {
        const turn = await seedTurn(c, user, { content, taint, taintComplete });
        expect(await indexOne(c, user, { source: 'turn', sourceId: turn })).toBe('indexed');
        expect((await chunksOf(c, user, turn))[0], content).toMatchObject({ trust, taint: want });
      }
    });
  });

  it('keeps the chunks of an unchanged source; an update replaces them and clears their vectors', async () => {
    await indexed(async (c, user) => {
      const item = await seedMemory(c, user, { content: 'first' });
      await indexOne(c, user, memory(item));
      const [before] = await chunksOf(c, user, item);
      await c.query(`UPDATE memory.index_chunk SET embedding = '[1,2]', embedding_model = 'm'`);

      await c.query(QUEUE_SQL, [user, 'memory', item]);
      expect(await indexOne(c, user, memory(item))).toBe('indexed');
      expect(await chunksOf(c, user, item)).toMatchObject([{ id: before!.id, embedding: '[1,2]' }]);

      await c.query(`UPDATE memory.memory_item SET content = 'second' WHERE id = $1`, [item]);
      expect(await indexOne(c, user, memory(item))).toBe('indexed');
      const [after, ...rest] = await chunksOf(c, user, item);
      expect(rest).toEqual([]);
      expect(after).toMatchObject({ content: 'second', embedding: null });
      expect(after!.id).not.toBe(before!.id);
    });
  });

  it('rewrites the chunks with the new scope after a scope-only update', async () => {
    await indexed(async (c, user) => {
      const item = await seedMemory(c, user, { scope: 'team', content: 'same text' });
      await indexOne(c, user, memory(item));
      const [before] = await chunksOf(c, user, item);
      expect(before).toMatchObject({ scope: 'team' });

      await c.query(`UPDATE memory.memory_item SET scope = 'private' WHERE id = $1`, [item]);
      expect(await indexOne(c, user, memory(item))).toBe('indexed');
      const [after] = await chunksOf(c, user, item);
      expect(after).toMatchObject({ scope: 'private', content: 'same text' });
      expect(after!.id).not.toBe(before!.id);
    });
  });

  it('leaves no chunk of a source deleted between queueing and indexing', async () => {
    await indexed(async (c, user) => {
      const deleted = await seedMemory(c, user);
      await c.query('DELETE FROM memory.memory_item WHERE id = $1', [deleted]);
      // The delete left its tombstone in the queue.
      expect(await queueOf(c, user)).toMatchObject([{ source_id: deleted }]);
      expect(await indexOne(c, user, memory(deleted))).toBe('indexed');

      // A chunk written for a source that is gone by the time its queue row is drained.
      const kept = await seedMemory(c, user);
      await indexOne(c, user, memory(kept));
      const ghost = unique();
      await c.query('UPDATE memory.index_chunk SET source_id = $1 WHERE source_id = $2', [
        ghost,
        kept,
      ]);
      await c.query(QUEUE_SQL, [user, 'memory', ghost]);
      expect(await indexOne(c, user, memory(ghost))).toBe('indexed');
      expect(await chunksOf(c, user)).toEqual([]);
      expect(await queueOf(c, user)).toEqual([]);
    });
  });

  it('never indexes a built-in skill', async () => {
    await indexed(async (c, user) => {
      await seedSkill(c, user, BUILTIN_SKILL);
      expect(await indexOne(c, user, { source: 'skill', sourceId: BUILTIN_SKILL })).toBe('indexed');
      expect(await chunksOf(c, user)).toEqual([]);
      expect(await queueOf(c, user)).toEqual([]);
    });
  });

  it('stores sourcePath on every chunk of a document that has one, NULL otherwise', async () => {
    await indexed(async (c, user) => {
      const doc: SourceDocument = {
        agentId: null,
        scope: 'shared',
        trust: 'trusted',
        taint: [],
        title: 'notes.txt',
        text: LONG_TEXT,
        at: new Date(),
      };
      const load: SourceLoader = (_c, _source, id) =>
        Promise.resolve(id === 'with' ? { ...doc, sourcePath: '/team/notes.txt' } : doc);
      for (const id of ['with', 'without']) {
        await c.query(QUEUE_SQL, [user, 'file', id]);
        expect(await indexOne(c, user, { source: 'file', sourceId: id }, { load })).toBe('indexed');
      }
      const withPath = await chunksOf(c, user, 'with');
      expect(withPath.length).toBeGreaterThan(1);
      expect(new Set(withPath.map((r) => r.source_path))).toEqual(new Set(['/team/notes.txt']));
      const without = await chunksOf(c, user, 'without');
      expect(new Set(without.map((r) => r.source_path))).toEqual(new Set([null]));
    });
  });

  it('retries and counts a poisoned row without stopping the others, and stops draining it at 5 attempts', async () => {
    await indexed(async (c, user) => {
      const [bad, good] = [await seedMemory(c, user), await seedMemory(c, user)];
      const load: SourceLoader = () => Promise.reject(new Error('secret content'));
      const warn = vi.fn();
      expect(await indexOne(c, user, memory(bad), { load, logger: { warn } })).toBe('failed');
      expect(await indexOne(c, user, memory(good))).toBe('indexed');
      expect(await queueOf(c, user)).toEqual([
        { source: 'memory', source_id: bad, attempts: 1, last_error: 'Error' },
      ]);

      for (let attempt = 2; attempt <= MAX_ATTEMPTS; attempt += 1) {
        expect(await indexOne(c, user, memory(bad), { load, logger: { warn } })).toBe('failed');
      }
      expect(await indexOne(c, user, memory(bad), { logger: { warn } })).toBe('skipped');
      expect(await queueOf(c, user)).toMatchObject([{ source_id: bad, attempts: MAX_ATTEMPTS }]);
      expect(await chunksOf(c, user, bad)).toEqual([]);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(warn.mock.calls)).not.toContain('secret');
    });
  });

  it('takes the queue row before the SAVEPOINT, which covers only the read and the chunk writes', async () => {
    await indexed(async (c, user) => {
      const item = await seedMemory(c, user, { content: 'kept' });
      await indexOne(c, user, memory(item));
      const seen: string[] = [];
      const recording = {
        query: (text: string, values?: unknown[]) => (seen.push(text), c.query(text, values)),
      } as unknown as Db;

      expect(await indexOne(recording, user, memory(item))).toBe('skipped');
      expect(seen).toHaveLength(1);
      expect(seen[0]).toMatch(/index_queue[\s\S]*FOR UPDATE SKIP LOCKED/);

      // A write that fails after the old chunks were deleted: the SAVEPOINT brings them back.
      await c.query(QUEUE_SQL, [user, 'memory', item]);
      const broken = { scope: 'nowhere', trust: 'trusted', taint: [], title: 't', text: 'new' };
      const load: SourceLoader = () =>
        Promise.resolve({ ...broken, agentId: null, at: new Date() } as unknown as SourceDocument);
      seen.length = 0;
      expect(await indexOne(recording, user, memory(item), { load })).toBe('failed');
      expect(seen[0]).toMatch(/FOR UPDATE SKIP LOCKED/);
      expect(seen[1]).toBe('SAVEPOINT index_one');
      const end = seen.indexOf('ROLLBACK TO SAVEPOINT index_one');
      expect(seen.slice(2, end).every((text) => text.includes('memory.index_chunk'))).toBe(true);
      expect(seen.slice(end + 1)).toHaveLength(1);
      expect(await chunksOf(c, user, item)).toMatchObject([{ content: 'kept' }]);
      expect(await queueOf(c, user)).toMatchObject([{ attempts: 1, last_error: 'pg:23514' }]);
    });
  });

  it('indexes, backfills and sweeps a turn and a custom skill with only the roles of memory-engine', async () => {
    const user = unique();
    await inTx(pool, user, async (c) => {
      await createEngineRole(c);
      const old = await seedTurn(c, user, { content: 'before the user was indexed' });
      await ensureUser(c, user);
      const turn = await seedTurn(c, user, { content: 'a turn' });
      await seedSkill(c, user, 'my-skill');
      // A locking read of a source row would fail here with a permission error (42501).
      await c.query(`SET LOCAL ROLE ${ENGINE_ROLE}`);
      expect(await indexOne(c, user, { source: 'turn', sourceId: turn })).toBe('indexed');
      expect(await indexOne(c, user, { source: 'skill', sourceId: 'my-skill' })).toBe('indexed');
      expect(await backfillStep(c, user)).toMatchObject({ turn: 2, skill: 1 });
      expect((await sweep(c, user)).ran).toBe(true);
      expect(await indexOne(c, user, { source: 'turn', sourceId: old })).toBe('indexed');
      const sources = (await chunksOf(c, user)).map((r) => r.source_id).sort();
      expect(sources).toEqual([old, turn, 'my-skill'].sort());
    });
  });
});
