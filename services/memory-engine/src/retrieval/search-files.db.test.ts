/**
 * search and callerScope over real Postgres for the `files` source: a search returns only the
 * files the calling agent could read with the files tool. Every test runs in one transaction that
 * takes the migration lock first and is rolled back (inTx of retrieval-harness.ts), as
 * memory-engine's own roles. Skipped without DATABASE_URL.
 */
import type { RetrievalSource } from '@magnet/api-contract/retrieval';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { fileScope } from './file-source.js';
import {
  asTenant,
  createEngineRole,
  ENGINE_ROLE,
  hasDb,
  inTx,
  openPool,
  seedChunk,
  seedTask,
  unique,
} from './retrieval-harness.js';
import { callerScope } from './scope.js';
import { MAX_HITS_PER_SOURCE, search } from './search.js';
import type { Hit } from './search.js';
import type { Db } from './sources.js';

const SHA = 'a'.repeat(64);
const OTHER_SHA = 'b'.repeat(64);
const TITLE_MAX = 300;
const ALL: RetrievalSource[] = ['memory', 'history', 'skills', 'files'];

/** One `file` chunk as the indexer stores it (file-source.ts fileDoc, index-write.ts). */
interface FileChunkSeed {
  path: string;
  sha256?: string;
  content?: string;
  sourceId?: string;
  chunkNo?: number;
}

const FILE_CHUNK_SQL = `INSERT INTO memory.index_chunk (id, user_id, source, source_id, chunk_no,
    agent_id, scope, thread_id, title, content, trust, taint, source_version, source_at,
    source_path, file_sha256)
  VALUES ($1, $2, 'file', $3, $4, $5, $6, $7, $8, $9, 'untrusted', $10, 'v1',
    '2026-01-01T00:00:00Z', $11, $12)`;

/**
 * Stores one `file` chunk of `user` (app.user_id must be `user`), scoped from its path as the
 * indexer scopes it, with the title cut to 300 characters; returns its source id (the file id).
 */
async function seedFileChunk(c: Db, user: string, seed: FileChunkSeed): Promise<string> {
  const sourceId = seed.sourceId ?? unique();
  const s = fileScope(seed.path);
  const title = seed.path.slice(0, TITLE_MAX);
  await c.query(FILE_CHUNK_SQL, [
    unique(),
    user,
    sourceId,
    seed.chunkNo ?? 0,
    s.agentId,
    s.scope,
    s.threadId,
    title,
    seed.content ?? seed.path,
    s.taint,
    seed.path,
    seed.sha256 ?? SHA,
  ]);
  return sourceId;
}

const EVENT_SQL = `INSERT INTO event_log.event (id, type, payload, occurred_at, user_id, source, trust)
  VALUES ($1, 'message.received', $2, now(), $3, 'web-app', 'user')`;

/** Stores a human message in `thread` carrying `attachments`; returns its event id. */
async function seedMessage(c: Db, user: string, thread: string, attachments: unknown[]) {
  const id = unique();
  await c.query(EVENT_SQL, [id, JSON.stringify({ threadId: thread, attachments }), user]);
  return id;
}

/**
 * A task of `agent` started by the message `event`: its source event, or for a sub-agent's child
 * task (`sub`) its correlation id, as a later task of the same conversation carries it.
 */
async function wokenTask(c: Db, user: string, agent: string, event: string, sub = false) {
  const task = await seedTask(c, user, agent, sub);
  const column = sub ? 'correlation_id' : 'source_event_id';
  await c.query('SET LOCAL ROLE runtime_owner');
  await c.query(`UPDATE runtime.task SET ${column} = $2 WHERE id = $1`, [task, event]);
  await c.query('RESET ROLE');
  return task;
}

/** Gives `agent` of `user` a computer settings row (and the registry rows its policy checks). */
async function seedSettings(c: Db, user: string, agent: string, sharedEnabled: boolean) {
  await c.query(`INSERT INTO registry.agent (id, owner_id, status) VALUES ($1, $2, 'active')`, [
    agent,
    user,
  ]);
  await c.query(
    `INSERT INTO computer.agent_settings (user_id, agent_id, isolated, shared_enabled)
     VALUES ($1, $2, true, $3)`,
    [user, agent, sharedEnabled],
  );
}

type Ids = 'user' | 'other' | 'agent' | 'peer' | 'open' | 'closed' | 'thread' | 'elsewhere';
type Tasks = 'task' | 'subTask' | 'openTask' | 'closedTask' | 'otherTask';
type FilesWorld = Record<Ids | Tasks, string> & { long: string; capped: string };

/**
 * One user with four agents (the caller, a peer, an isolated agent with shared files and one
 * without) and another user whose rows reuse the caller's ids. Every file chunk's content is
 * `harbour <name>`.
 */
async function seedFilesWorld(c: Db): Promise<FilesWorld> {
  const [user, other, agent, peer, open, closed, thread, elsewhere] = Array.from(
    { length: 8 },
    unique,
  );
  const long = `uploads/${thread}/${'l'.repeat(TITLE_MAX + 20)}.txt`;
  await asTenant(c, user);
  await c.query('INSERT INTO registry."user" (id, username) VALUES ($1, $2)', [user, `f-${user}`]);
  await seedSettings(c, user, open, true);
  await seedSettings(c, user, closed, false);
  const ref = (path: string, sha256: string = SHA) => ({ path, version: 1, sha256 });
  const event = await seedMessage(c, user, thread, [
    ref(`uploads/${thread}/attached.txt`),
    ref(long),
    ref(`uploads/${thread}/changed.txt`),
    { path: `uploads/${thread}/unhashed.txt`, version: 1 },
  ]);
  const away = await seedMessage(c, user, elsewhere, [ref(`uploads/${elsewhere}/away.txt`)]);
  const files: [name: string, path: string, sha256?: string][] = [
    ['ownFolder', `agents/${agent}/notes.txt`],
    ['peerFolder', `agents/${peer}/notes.txt`],
    ['closedFolder', `agents/${closed}/notes.txt`],
    ['shared', 'docs/plan.txt'],
    ['reserved', 'uploads/inbox/loose.txt'],
    ['attached', `uploads/${thread}/attached.txt`],
    ['long', long],
    ['changed', `uploads/${thread}/changed.txt`, OTHER_SHA],
    ['unhashed', `uploads/${thread}/unhashed.txt`],
    ['unrelated', `uploads/${thread}/unrelated.txt`],
    ['away', `uploads/${elsewhere}/away.txt`],
  ];
  for (const [name, path, sha256] of files) {
    await seedFileChunk(c, user, { path, content: `harbour ${name}`, sha256 });
  }
  const capped = unique();
  for (const chunkNo of [0, 1, 2]) {
    const content = `harbour capped${String(chunkNo)}`;
    await seedFileChunk(c, user, { path: 'docs/big.txt', sourceId: capped, chunkNo, content });
  }
  await seedChunk(c, user, { source: 'memory', content: 'harbour teamMemory' });
  await seedChunk(c, user, { source: 'turn', thread, content: 'harbour threadTurn' });
  await seedChunk(c, user, { source: 'skill', sourceId: 'open-skill', content: 'harbour skill' });
  await seedChunk(c, user, { source: 'skill', sourceId: 'off-skill', content: 'harbour offSkill' });
  await asTenant(c, other);
  for (const path of [`agents/${agent}/notes.txt`, 'docs/plan.txt']) {
    await seedFileChunk(c, other, { path, content: 'harbour otherUser' });
  }
  const otherTask = await wokenTask(c, other, agent, await seedMessage(c, other, thread, []));
  const task = await wokenTask(c, user, agent, event);
  const subTask = await wokenTask(c, user, agent, event, true);
  await wokenTask(c, user, agent, away);
  const openTask = await wokenTask(c, user, open, event);
  const closedTask = await wokenTask(c, user, closed, event);
  const ids = { user, other, agent, peer, open, closed, thread, elsewhere };
  return { ...ids, task, subTask, openTask, closedTask, otherTask, long, capped };
}

/** The seeded rows a result holds, by name (content `harbour <name>`), sorted. */
const names = (hits: Hit[]): string[] => hits.map((h) => h.snippet.split(' ')[1] ?? '').sort();
/** The same without the chunks of docs/big.txt, of which an equal-rank pair is kept. */
const single = (hits: Hit[]): string[] => names(hits).filter((n) => !n.startsWith('capped'));

describe.skipIf(!hasDb)(
  'search of files under the files tool scope (requires DATABASE_URL)',
  () => {
    let pool: pg.Pool;
    beforeAll(() => {
      pool = openPool();
    });
    afterAll(async () => {
      await pool.end();
    });

    /** Seeds the world, switches to memory-engine's roles and runs `fn` as the first user. */
    const world = (fn: (c: pg.PoolClient, w: FilesWorld) => Promise<void>): Promise<void> =>
      inTx(pool, unique(), async (c) => {
        await createEngineRole(c);
        const w = await seedFilesWorld(c);
        await c.query(`SET LOCAL ROLE ${ENGINE_ROLE}`);
        await asTenant(c, w.user);
        await fn(c, w);
      });

    /** A search by the task `task` in the world's thread, with the scope callerScope reads. */
    const searchAs = async (
      c: Db,
      w: FilesWorld,
      task: string,
      sources: RetrievalSource[] = ['files'],
      onlyRefs: string[] = [],
    ): Promise<Hit[]> => {
      const caller = await callerScope(c, task);
      const { agentId, sharedAllowed, attachments } = caller;
      const req = { query: 'harbour', limit: 20, threadId: w.thread, sources, onlyRefs };
      return search(c, { ...req, agentId, sharedAllowed, attachments });
    };

    it('returns its own folder, the shared root and the attached uploads, nothing else', async () => {
      await world(async (c, w) => {
        const caller = await callerScope(c, w.task);
        expect(caller).toEqual({
          agentId: w.agent,
          subAgent: false,
          sharedAllowed: true,
          attachments: [
            { path: `uploads/${w.thread}/attached.txt`, sha256: SHA },
            { path: w.long, sha256: SHA },
            { path: `uploads/${w.thread}/changed.txt`, sha256: SHA },
          ],
        });
        const hits = await searchAs(c, w, w.task);
        expect(single(hits)).toEqual(['attached', 'long', 'ownFolder', 'shared']);
        const long = hits.find((h) => h.snippet === 'harbour long');
        expect(long).toMatchObject({ source: 'files', ref: w.long, taint: ['web'] });
        expect(long?.title).toBe(w.long.slice(0, TITLE_MAX));
        const own = hits.find((h) => h.snippet === 'harbour ownFolder');
        expect(own).toMatchObject({ ref: `agents/${w.agent}/notes.txt`, taint: [] });
      });
    });

    it("never returns another agent's folder, also when the shared root is allowed", async () => {
      await world(async (c, w) => {
        for (const task of [w.task, w.openTask]) {
          expect(names(await searchAs(c, w, task))).not.toContain('peerFolder');
        }
        expect(names(await searchAs(c, w, w.openTask))).not.toContain('ownFolder');
      });
    });

    it('gates the shared root as the files tool does: open without a row or with shared files', async () => {
      await world(async (c, w) => {
        const sharedOf = async (task: string) => (await callerScope(c, task)).sharedAllowed;
        expect([await sharedOf(w.task), await sharedOf(w.openTask)]).toEqual([true, true]);
        expect(await sharedOf(w.closedTask)).toBe(false);
        expect(names(await searchAs(c, w, w.openTask))).toContain('shared');
        const closed = await searchAs(c, w, w.closedTask);
        expect(closed.filter((h) => h.ref.startsWith('docs/'))).toEqual([]);
        expect(names(closed)).toContain('closedFolder');
        // uploads/ is never part of the shared root, even for a path the indexer scoped as shared.
        expect(names(await searchAs(c, w, w.openTask))).not.toContain('reserved');
      });
    });

    it('returns an upload only by full path and sha256 among the task attachments', async () => {
      await world(async (c, w) => {
        const found = names(await searchAs(c, w, w.task));
        expect(found).toEqual(expect.arrayContaining(['attached', 'long']));
        // Another thread's attachment, an unattached upload, changed bytes, no sha256 in the entry.
        for (const name of ['away', 'unrelated', 'changed', 'unhashed']) {
          expect(found).not.toContain(name);
        }
      });
    });

    it('keeps the skill rule with every source named', async () => {
      await world(async (c, w) => {
        expect(names(await searchAs(c, w, w.task, ALL))).not.toContain('skill');
        const listed = names(await searchAs(c, w, w.task, ALL, ['open-skill']));
        expect(listed).toContain('skill');
        expect(listed).not.toContain('offSkill');
      });
    });

    it("never returns another user's file", async () => {
      await world(async (c, w) => {
        expect(names(await searchAs(c, w, w.task, ALL))).not.toContain('otherUser');
        await asTenant(c, w.other);
        expect(names(await searchAs(c, w, w.otherTask))).toEqual(['otherUser', 'otherUser']);
      });
    });

    it("searches a sub-agent's task as its parent's agent", async () => {
      await world(async (c, w) => {
        const sub = await callerScope(c, w.subTask);
        expect(sub).toMatchObject({ agentId: w.agent, subAgent: true, sharedAllowed: true });
        expect(single(await searchAs(c, w, w.subTask))).toEqual(
          single(await searchAs(c, w, w.task)),
        );
      });
    });

    it('mixes sources in the fused list and keeps at most two hits per file', async () => {
      await world(async (c, w) => {
        const hits = await searchAs(c, w, w.task, ALL, ['open-skill']);
        expect(new Set(hits.map((h) => h.source))).toEqual(new Set(ALL));
        const big = hits.filter((h) => h.snippet.startsWith('harbour capped'));
        expect(big).toHaveLength(MAX_HITS_PER_SOURCE);
        expect(big.map((h) => h.ref)).toEqual(['docs/big.txt', 'docs/big.txt']);
      });
    });
  },
);
