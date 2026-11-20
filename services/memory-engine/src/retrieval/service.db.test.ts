/**
 * The Retrieval Search handler end to end over real Postgres: the real callerScope, wantedModel
 * and search, keyword-only (no embedder), on a pool that acts as memory_engine_reader. The rows
 * are committed, so every test holds the migration lock on a guard connection (withGuard of
 * retrieval-harness.ts), uses fresh user ids and deletes in a finally block what cleanup does not
 * (its runtime.task and runtime.sub_agent rows). Skipped without DATABASE_URL.
 */
import { Code, ConnectError, createContextValues } from '@connectrpc/connect';
import type { HandlerContext } from '@connectrpc/connect';
import { withUserContext } from '@magnet/db';
import { peerSpiffeId, spiffeId } from '@magnet/service-kit';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { RetrievalSettings } from '../config.js';
import { fileScope } from './file-source.js';
import { recordingStore } from './files-harness.js';
import {
  dbUrl,
  hasDb,
  openPool,
  recordingPool,
  seedChunk,
  seedTask,
  unique,
  withGuard,
} from './retrieval-harness.js';
import type { ChunkSeed } from './retrieval-harness.js';
import type { Hit } from './search.js';
import { createRetrievalHandlers } from './service.js';
import type { RetrievalDeps, SearchReq } from './service.js';
import type { Db } from './sources.js';

const ALL = ['memory', 'history', 'skills', 'files'];
const worker = {
  values: createContextValues().set(peerSpiffeId, spiffeId('agent-worker')),
} as HandlerContext;

const FILE_CHUNK_SQL = `INSERT INTO memory.index_chunk (id, user_id, source, source_id, chunk_no,
    agent_id, scope, thread_id, title, content, trust, taint, source_version, source_at,
    source_path, file_sha256)
  VALUES ($1, $2, 'file', $3, 0, $4, $5, $6, $7, $8, 'untrusted', $9, 'v1',
    '2026-01-01T00:00:00Z', $7, $10)`;

/** Stores one `file` chunk scoped from its path as the indexer scopes it (search-files.db.test.ts). */
async function seedFile(c: Db, user: string, path: string, content: string): Promise<void> {
  const s = fileScope(path);
  const scoped = [s.agentId, s.scope, s.threadId, path, content, s.taint];
  await c.query(FILE_CHUNK_SQL, [unique(), user, unique(), ...scoped, 'a'.repeat(64)]);
}

const settings = (enabled: boolean): RetrievalSettings => ({
  enabled,
  intervalMs: 0,
  embeddingModel: undefined,
  gatewayUrl: undefined,
});

interface Seeded {
  user: string;
  other: string;
  agent: string;
  thread: string;
  task: string;
  subTask: string;
  otherTask: string;
}

/** Commits the rows of both users; every row's content is `harbour <name>`. */
async function seed(pool: pg.Pool, user: string, other: string): Promise<Seeded> {
  const [agent, peer, thread, elsewhere] = Array.from({ length: 4 }, unique);
  const mine = { scope: 'private', agent };
  const theirs = { scope: 'private', agent: peer };
  const chunks: [name: string, seed: ChunkSeed][] = [
    ['teamMemory', { source: 'memory' }],
    ['ownMemory', { source: 'memory', ...mine }],
    ['peerMemory', { source: 'memory', ...theirs }],
    ['threadTurn', { source: 'turn', thread, agent: peer, trust: 'untrusted', taint: ['web'] }],
    ['elsewhereTurn', { source: 'turn', thread: elsewhere, agent }],
    ['peerTurn', { source: 'turn', thread: elsewhere, agent: peer }],
    ['openSkill', { source: 'skill', sourceId: 'open-skill' }],
    ['peerSkill', { source: 'skill', sourceId: 'peer-skill', ...theirs }],
  ];
  const files = [
    ['ownFolder', `agents/${agent}/notes.txt`],
    ['peerFolder', `agents/${peer}/notes.txt`],
    ['shared', 'docs/plan.txt'],
  ];
  const [task, subTask] = await withUserContext(pool, user, async (c) => {
    for (const [name, s] of chunks) await seedChunk(c, user, { ...s, content: `harbour ${name}` });
    for (const [name = '', path = ''] of files) {
      await seedFile(c, user, path, `harbour ${name}`);
    }
    return [await seedTask(c, user, agent), await seedTask(c, user, agent, true)];
  });
  const otherTask = await withUserContext(pool, other, async (c) => {
    await seedChunk(c, other, { source: 'memory', content: 'harbour otherMemory' });
    await seedChunk(c, other, { source: 'turn', thread, agent, content: 'harbour otherTurn' });
    await seedFile(c, other, 'docs/plan.txt', 'harbour otherFile');
    return seedTask(c, other, agent);
  });
  return { user, other, agent, thread, task, subTask, otherTask };
}

/** Deletes the task and sub-agent rows seed committed for `user`. */
async function dropTasks(pool: pg.Pool, user: string): Promise<void> {
  await withUserContext(pool, user, async (c) => {
    await c.query('SET LOCAL ROLE runtime_owner');
    await c.query('DELETE FROM runtime.sub_agent WHERE user_id = $1', [user]);
    await c.query('DELETE FROM runtime.task WHERE user_id = $1', [user]);
  });
}

/** The seeded rows a result holds, by name, sorted. */
const names = (hits: Hit[]): string[] => hits.map((h) => h.snippet.split(' ')[1] ?? '').sort();

describe.skipIf(!hasDb)('Retrieval.Search end to end (requires DATABASE_URL)', () => {
  let pool: pg.Pool;
  let engine: pg.Pool;
  beforeAll(() => {
    pool = openPool();
    engine = new pg.Pool({ connectionString: dbUrl });
    engine.on('connect', (c) => void c.query('SET ROLE memory_engine_reader'));
  });
  afterAll(async () => {
    await engine.end();
    await pool.end();
  });

  /** Seeds both users, runs `fn` under the guard and removes every committed row. */
  const committed = (fn: (s: Seeded) => Promise<void>): Promise<void> => {
    const [user, other] = [unique(), unique()];
    return withGuard(pool, [user, other], async () => {
      try {
        await fn(await seed(pool, user, other));
      } finally {
        await dropTasks(pool, user);
        await dropTasks(pool, other);
      }
    });
  };

  const deps = (over: Partial<RetrievalDeps> = {}): RetrievalDeps => ({
    retrieval: settings(true),
    embedder: undefined,
    store: recordingStore(),
    ...over,
  });

  const request = (s: Seeded, over: Partial<SearchReq> = {}): SearchReq => ({
    userId: s.user,
    taskId: s.task,
    threadId: s.thread,
    query: 'harbour',
    sources: ALL,
    limit: 20,
    onlyRefs: ['open-skill'],
    ...over,
  });

  it('returns exactly the rows the scope rule allows, each with its own taint', async () => {
    await committed(async (s) => {
      const res = await createRetrievalHandlers(engine, deps()).search(request(s), worker);
      expect(res.unavailable).toBe(false);
      expect(res.unavailableSources).toEqual([]);
      expect(names(res.hits)).toEqual(
        [
          'teamMemory',
          'ownMemory',
          'threadTurn',
          'elsewhereTurn',
          'openSkill',
          'ownFolder',
          'shared',
        ].sort(),
      );
      const byName = new Map(res.hits.map((h) => [h.snippet.split(' ')[1], h]));
      expect(byName.get('threadTurn')?.taint).toEqual(['web']);
      expect(byName.get('teamMemory')?.taint).toEqual([]);
      expect(byName.get('ownFolder')).toMatchObject({
        source: 'files',
        ref: `agents/${s.agent}/notes.txt`,
        taint: [],
      });
      expect(byName.get('shared')).toMatchObject({ ref: 'docs/plan.txt', taint: ['web'] });
    });
  });

  it("searches a sub-agent's task as its parent's agent", async () => {
    await committed(async (s) => {
      const handlers = createRetrievalHandlers(engine, deps());
      const parent = await handlers.search(request(s), worker);
      const sub = await handlers.search(request(s, { taskId: s.subTask }), worker);
      expect(names(sub.hits)).toEqual(names(parent.hits));
    });
  });

  it("answers task_unknown for another user's task", async () => {
    await committed(async (s) => {
      const handlers = createRetrievalHandlers(engine, deps());
      const error = await handlers.search(request(s, { taskId: s.otherTask }), worker).then(
        () => undefined,
        (e: unknown) => ConnectError.from(e),
      );
      expect(error).toMatchObject({ code: Code.NotFound, rawMessage: 'task_unknown' });
    });
  });

  it('answers unavailable with the flag off and reads nothing', async () => {
    await committed(async (s) => {
      const recorder = recordingPool(engine, { users: [s.user] });
      const off = deps({ retrieval: settings(false) });
      const res = await createRetrievalHandlers(recorder.pool, off).search(request(s), worker);
      expect(res).toEqual({ unavailable: true, hits: [], unavailableSources: [] });
      expect(recorder.log).toEqual([]);
    });
  });

  it('lists files as unavailable without a store and still answers the other sources', async () => {
    await committed(async (s) => {
      const res = await createRetrievalHandlers(engine, deps({ store: undefined })).search(
        request(s),
        worker,
      );
      expect(res.unavailableSources).toEqual(['files']);
      expect(names(res.hits)).toEqual(
        expect.arrayContaining(['teamMemory', 'ownMemory', 'threadTurn', 'openSkill']),
      );
    });
  });
});
