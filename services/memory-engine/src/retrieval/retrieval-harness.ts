/**
 * Shared helpers of the retrieval DB tests: pool, migration-lock wrappers, seeding, reads and a
 * recording pool.
 *
 * Test files run in parallel against one database and other files re-apply migrations, so a test
 * transaction takes the migration lock first (`inTx`). A test whose transactions are the
 * indexer's own (pool, two connections, concurrent runs) cannot do that inside each of them: it
 * holds the migration lock for the session on a guard connection instead (`withGuard`), as
 * withPair of packages/db/src/plan-concurrency.db.test.ts does, and no transaction under the
 * guard takes the lock itself.
 */
import { withUserContext } from '@magnet/db';
import { createLogger } from '@magnet/service-kit';
import type { Logger } from '@magnet/service-kit';
import pg from 'pg';
import type { Db } from './sources.js';

export const dbUrl = process.env.DATABASE_URL ?? '';
export const hasDb = dbUrl !== '';
/** MIGRATION_LOCK_KEY of packages/db/src/migrate.ts. */
export const MIGRATION_LOCK_KEY = 7_421_001;
export const logger: Logger = createLogger('memory-engine-test', 'silent');

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const TAIL_LEN = 25;
/** A fresh valid ULID (first char 0 keeps it within 128 bits). */
export const unique = (): string =>
  '0' + Array.from({ length: TAIL_LEN }, () => CROCKFORD[Math.floor(Math.random() * 32)]).join('');

export const openPool = (): pg.Pool => new pg.Pool({ connectionString: dbUrl });

/** RLS policies read `app.user_id`, so tests set it inside the transaction. */
export const asTenant = (c: Db, user: string): Promise<unknown> =>
  c.query("SELECT set_config('app.user_id', $1, true)", [user]);

/** Runs `fn` as `user` in a transaction that takes the migration lock first and is rolled back. */
export async function inTx(
  pool: pg.Pool,
  user: string,
  fn: (c: pg.PoolClient) => Promise<void>,
): Promise<void> {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    await c.query('SELECT pg_advisory_xact_lock($1)', [MIGRATION_LOCK_KEY]);
    await asTenant(c, user);
    await fn(c);
  } finally {
    await c.query('ROLLBACK');
    c.release();
  }
}

/**
 * Holds the migration lock for the session on a guard connection while `fn` runs, then deletes
 * the committed rows of `users`. Transactions under the guard do not take the lock themselves.
 */
export async function withGuard(
  pool: pg.Pool,
  users: string[],
  fn: (guard: pg.PoolClient) => Promise<void>,
): Promise<void> {
  const guard = await pool.connect();
  try {
    await guard.query('SELECT pg_advisory_lock($1)', [MIGRATION_LOCK_KEY]);
    await fn(guard);
  } finally {
    await guard.query('ROLLBACK').catch(() => undefined);
    for (const user of users) await cleanup(pool, user);
    await guard.query('SELECT pg_advisory_unlock($1)', [MIGRATION_LOCK_KEY]);
    guard.release();
  }
}

/** Deletes everything a test committed for one user: sources first, then the index rows. */
export async function cleanup(pool: pg.Pool, user: string): Promise<void> {
  await withUserContext(pool, user, async (c) => {
    await c.query('DELETE FROM memory.memory_item WHERE user_id = $1', [user]);
    await c.query('DELETE FROM history.interaction_turn WHERE user_id = $1', [user]);
    await c.query('DELETE FROM runtime.user_skills WHERE user_id = $1', [user]);
    await c.query('DELETE FROM memory.index_chunk WHERE user_id = $1', [user]);
    await c.query('DELETE FROM memory.index_queue WHERE user_id = $1', [user]);
    await c.query('DELETE FROM memory.index_state WHERE user_id = $1', [user]);
  });
}

export interface MemorySeed {
  id?: string;
  scope?: string;
  agent?: string | null;
  trust?: string;
  content?: string;
}

/** Inserts a memory item and returns its id. */
export async function seedMemory(c: Db, user: string, seed: MemorySeed = {}): Promise<string> {
  const id = seed.id ?? unique();
  await c.query(
    `INSERT INTO memory.memory_item (id, scope, agent_id, trust, content, user_id, kind, confidence, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, 'fact', 1, now())`,
    [
      id,
      seed.scope ?? 'team',
      seed.agent ?? null,
      seed.trust ?? 'trusted',
      seed.content ?? 'x',
      user,
    ],
  );
  return id;
}

export interface TurnSeed {
  thread?: string;
  agent?: string | null;
  content?: string;
  taint?: string[];
  /** The row's taint_complete; default NULL, as a turn written before the column. */
  taintComplete?: boolean | null;
}

/** Inserts a turn and returns its id. */
export async function seedTurn(c: Db, user: string, seed: TurnSeed = {}): Promise<string> {
  const id = unique();
  await c.query(
    `INSERT INTO history.interaction_turn
       (id, user_id, thread_id, agent_id, role, content, taint, taint_complete)
     VALUES ($1, $2, $3, $4, 'user', $5, $6, $7)`,
    [
      id,
      user,
      seed.thread ?? unique(),
      seed.agent ?? null,
      seed.content ?? 'x',
      seed.taint ?? [],
      seed.taintComplete ?? null,
    ],
  );
  return id;
}

/** Inserts many turns in one statement (ids in ascending order). */
export async function seedTurns(c: Db, user: string, count: number): Promise<void> {
  await c.query(
    `INSERT INTO history.interaction_turn (id, user_id, thread_id, role, content)
     SELECT '0' || lpad(n::text, 25, '0'), $1, $2, 'user', 'turn ' || n
     FROM generate_series(1, $3::int) AS n`,
    [user, unique(), count],
  );
}

/** A built-in skill key of runtime.user_skills (user_skills_builtin_keys). */
export const BUILTIN_SKILL = 'web-research';

/** Inserts a skill; built-in exactly when the key is BUILTIN_SKILL. */
export async function seedSkill(
  c: Db,
  user: string,
  key: string,
  scopeAgent: string | null = null,
): Promise<string> {
  await c.query(
    `INSERT INTO runtime.user_skills (user_id, key, builtin, name, description, instructions, scope_agent_id)
     VALUES ($1, $2, $3, $4, 'what it is for', 'how to do it', $5)`,
    [user, key, key === BUILTIN_SKILL, `name of ${key}`, scopeAgent],
  );
  return key;
}

export interface ChunkRow {
  id: string;
  source: string;
  source_id: string;
  chunk_no: number;
  agent_id: string | null;
  scope: string;
  thread_id: string | null;
  title: string;
  content: string;
  trust: string;
  taint: string[];
  source_path: string | null;
  embedding: string | null;
}

/** The user's chunks, optionally of one source id, in a stable order. */
export async function chunksOf(c: Db, user: string, sourceId?: string): Promise<ChunkRow[]> {
  const res = await c.query<ChunkRow>(
    `SELECT id, source, source_id, chunk_no, agent_id, scope, thread_id, title, content, trust,
       taint, source_path, embedding::text AS embedding
     FROM memory.index_chunk WHERE user_id = $1 AND ($2::text IS NULL OR source_id = $2)
     ORDER BY source, source_id, chunk_no`,
    [user, sourceId ?? null],
  );
  return res.rows;
}

export interface QueueRow {
  source: string;
  source_id: string;
  attempts: number;
  last_error: string | null;
}

/** The user's queue rows in a stable order. */
export async function queueOf(c: Db, user: string): Promise<QueueRow[]> {
  const res = await c.query<QueueRow>(
    `SELECT source, source_id, attempts, last_error FROM memory.index_queue
     WHERE user_id = $1 ORDER BY source, source_id`,
    [user],
  );
  return res.rows;
}

/** Runs a read as `user` on the pool, outside any test transaction. */
export function readAs<T>(pool: pg.Pool, user: string, fn: (c: Db) => Promise<T>): Promise<T> {
  return withUserContext(pool, user, fn);
}

/** Resolves once backend `pid` waits for a lock; reads pg_locks on `c`, never the clock. */
export async function waitBlocked(c: Db, pid: number): Promise<void> {
  for (let tries = 0; tries < 10_000; tries += 1) {
    const res = await c.query('SELECT 1 FROM pg_locks WHERE pid = $1 AND NOT granted', [pid]);
    if (res.rows.length > 0) return;
  }
  throw new Error('the backend never waited for a lock');
}

/** One statement the recording pool saw. `ctx` is app.user_id as the database reported it. */
export interface Statement {
  tx: number;
  ctx: string | null;
  text: string;
  values: unknown[];
}

export interface Recorder {
  pool: pg.Pool;
  log: Statement[];
  /** `begin`, `end:<user>` per transaction, plus whatever the test pushes. */
  events: string[];
  open: () => number;
}

export interface RecorderOptions {
  /** The users memory.list_index_users is narrowed to: other test files commit users too. */
  users: string[];
  /** Runs before a statement is sent; lets a test interleave another connection. */
  before?: (text: string) => Promise<void>;
}

const CONTROL = new Set(['BEGIN', 'COMMIT', 'ROLLBACK']);

/**
 * A pool that records every statement of the transactions run through it, each with the
 * app.user_id the database reports right after it, and narrows the user listing to `users`.
 */
export function recordingPool(pool: pg.Pool, opts: RecorderOptions): Recorder {
  const log: Statement[] = [];
  const events: string[] = [];
  let seq = 0;
  let open = 0;
  const wrap = (client: pg.PoolClient): unknown => {
    let tx = 0;
    let user = '';
    const query = async (text: string, values: unknown[] = []): Promise<unknown> => {
      if (text === 'BEGIN') {
        seq += 1;
        tx = seq;
        open += 1;
      }
      await opts.before?.(text);
      const res = await client.query(text, values);
      if (text.includes('set_config')) user = String(values[0]);
      if (text === 'BEGIN') events.push('begin');
      if (text === 'COMMIT' || text === 'ROLLBACK') {
        open -= 1;
        events.push(`end:${user}`);
      }
      let ctx: string | null = null;
      if (!CONTROL.has(text)) {
        const seen = await client.query("SELECT current_setting('app.user_id', true) AS u");
        ctx = (seen.rows[0] as { u: string }).u;
      }
      log.push({ tx, ctx, text, values });
      return res;
    };
    return { query, release: () => client.release() };
  };
  const recording = {
    connect: async () => wrap(await pool.connect()),
    query: async (text: string, values: unknown[]) => {
      const res = await pool.query<{ user_id: string }>(text, values);
      return { ...res, rows: res.rows.filter((r) => opts.users.includes(r.user_id)) };
    },
  };
  return { pool: recording as unknown as pg.Pool, log, events, open: () => open };
}

/** The statements of each recorded transaction, in order. */
export function transactions(log: Statement[]): Statement[][] {
  const byTx = new Map<number, Statement[]>();
  for (const s of log) byTx.set(s.tx, [...(byTx.get(s.tx) ?? []), s]);
  return [...byTx.values()];
}

/** A NOLOGIN role with exactly memory-engine's two privilege roles, created inside `c`'s transaction. */
export const ENGINE_ROLE = 'memory_engine_retrieval_test';
export async function createEngineRole(c: Db): Promise<void> {
  await c.query(
    `CREATE ROLE ${ENGINE_ROLE} NOLOGIN IN ROLE memory_engine_reader, memory_engine_writer`,
  );
  await c.query(`GRANT ${ENGINE_ROLE} TO CURRENT_USER WITH INHERIT FALSE, SET TRUE`);
}

/** One index chunk as the indexer stores it; unset fields take the source's usual values. */
export interface ChunkSeed {
  source: 'memory' | 'turn' | 'skill';
  sourceId?: string;
  chunkNo?: number;
  agent?: string | null;
  scope?: string;
  thread?: string | null;
  content?: string;
  trust?: string;
  taint?: string[];
  at?: string;
  vector?: number[];
  model?: string;
}

const USUAL_SCOPE = { memory: 'team', turn: 'thread', skill: 'all_agents' };
const CHUNK_SQL = `INSERT INTO memory.index_chunk (id, user_id, source, source_id, chunk_no,
    agent_id, scope, thread_id, title, content, trust, taint, source_version, source_at, embedding,
    embedding_model)
  VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 't', $9, $10, $11, 'v1', $12, $13::vector, $14)`;

/** Stores one index chunk of `user` (app.user_id must be `user`) and returns its source id. */
export async function seedChunk(c: Db, user: string, seed: ChunkSeed): Promise<string> {
  const sourceId = seed.sourceId ?? unique();
  const vector = seed.vector ? `[${seed.vector.join(',')}]` : null;
  const [scope, trust] = [seed.scope ?? USUAL_SCOPE[seed.source], seed.trust ?? 'trusted'];
  const head = [unique(), user, seed.source, sourceId, seed.chunkNo ?? 0, seed.agent ?? null];
  const body = [scope, seed.thread ?? null, seed.content ?? 'x', trust, seed.taint ?? []];
  const tail = [seed.at ?? '2026-01-01T00:00:00Z', vector, seed.vector ? seed.model : null];
  await c.query(CHUNK_SQL, [...head, ...body, ...tail]);
  return sourceId;
}

/** Inserts a task of `agent` (a sub-agent's child task when `sub`) as runtime_owner. */
export async function seedTask(c: Db, user: string, agent: string, sub = false): Promise<string> {
  const id = unique();
  await asTenant(c, user);
  await c.query('SET LOCAL ROLE runtime_owner');
  await c.query(
    `INSERT INTO runtime.task (id, owner_agent_id, user_id, mode, delegation_depth)
     VALUES ($1, $2, $3, 'normal', 0)`,
    [id, agent, user],
  );
  const subAgent = `INSERT INTO runtime.sub_agent (id, user_id, agent_id, parent_task_id,
      root_task_id, child_task_id, depth, name, brief, tools_ceiling, status)
    VALUES ($1, $2, $3, $4, $4, $5, 1, 'n', 'b', '[]', 'running')`;
  if (sub) await c.query(subAgent, [unique(), user, agent, unique(), id]);
  await c.query('RESET ROLE');
  return id;
}

/**
 * Two users, two agents, two threads. `refs` holds each seeded row's search reference by name;
 * a row's content is `harbour <name>`. The other user's rows reuse this user's agent and thread
 * ids, so only row-level security keeps them apart.
 */
type WorldId =
  'user' | 'other' | 'agent' | 'peer' | 'thread' | 'elsewhere' | 'task' | 'subTask' | 'otherTask';
export type World = Record<WorldId, string> & { refs: Record<string, string> };

/** Seeds the world in `c`'s transaction (before any role switch) and leaves app.user_id = user. */
export async function seedWorld(c: Db): Promise<World> {
  const [user, other, agent, peer, thread, elsewhere] = Array.from({ length: 6 }, unique);
  const [mine, theirs] = [
    { scope: 'private', agent },
    { scope: 'private', agent: peer },
  ];
  const rows: [name: string, owner: string | undefined, seed: ChunkSeed][] = [
    ['teamMemory', user, { source: 'memory' }],
    ['ownMemory', user, { source: 'memory', ...mine }],
    ['peerMemory', user, { source: 'memory', ...theirs }],
    ['untrustedMemory', user, { source: 'memory', trust: 'untrusted', taint: ['web'] }],
    ['threadTurn', user, { source: 'turn', thread, agent: peer }],
    ['elsewhereTurn', user, { source: 'turn', thread: elsewhere, agent }],
    ['peerTurn', user, { source: 'turn', thread: elsewhere, agent: peer }],
    ['taintedTurn', user, { source: 'turn', thread, trust: 'untrusted', taint: ['web'] }],
    ['openSkill', user, { source: 'skill', sourceId: 'open-skill' }],
    ['ownSkill', user, { source: 'skill', sourceId: 'own-skill', ...mine }],
    ['peerSkill', user, { source: 'skill', sourceId: 'peer-skill', ...theirs }],
    ['offSkill', user, { source: 'skill', sourceId: 'off-skill' }],
    ['otherMemory', other, { source: 'memory' }],
    ['otherTurn', other, { source: 'turn', thread, agent }],
    ['otherSkill', other, { source: 'skill', sourceId: 'other-skill' }],
  ];
  const refs: Record<string, string> = {};
  for (const [name, owner = user, seed] of rows) {
    await asTenant(c, owner);
    const id = await seedChunk(c, owner, { content: `harbour ${name}`, ...seed });
    refs[name] = seed.source === 'turn' ? `${seed.thread ?? ''}/${id}` : id;
  }
  const otherTask = await seedTask(c, other, agent);
  const [task, subTask] = [await seedTask(c, user, agent), await seedTask(c, user, agent, true)];
  return { user, other, agent, peer, thread, elsewhere, task, subTask, otherTask, refs };
}
