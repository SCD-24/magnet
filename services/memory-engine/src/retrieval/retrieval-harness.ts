import { withUserContext } from '@magnet/db';
import { createLogger } from '@magnet/service-kit';
import type { Logger } from '@magnet/service-kit';
import pg from 'pg';
import type { Db } from './sources.js';

export const dbUrl = process.env.DATABASE_URL ?? '';
export const hasDb = dbUrl !== '';
export const MIGRATION_LOCK_KEY = 7_421_001;
export const logger: Logger = createLogger('memory-engine-test', 'silent');

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const TAIL_LEN = 25;
export const unique = (): string =>
  '0' + Array.from({ length: TAIL_LEN }, () => CROCKFORD[Math.floor(Math.random() * 32)]).join('');

export const openPool = (): pg.Pool => new pg.Pool({ connectionString: dbUrl });

export const asTenant = (c: Db, user: string): Promise<unknown> =>
  c.query("SELECT set_config('app.user_id', $1, true)", [user]);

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

export async function seedTurns(c: Db, user: string, count: number): Promise<void> {
  await c.query(
    `INSERT INTO history.interaction_turn (id, user_id, thread_id, role, content)
     SELECT '0' || lpad(n::text, 25, '0'), $1, $2, 'user', 'turn ' || n
     FROM generate_series(1, $3::int) AS n`,
    [user, unique(), count],
  );
}

export const BUILTIN_SKILL = 'web-research';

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

export async function queueOf(c: Db, user: string): Promise<QueueRow[]> {
  const res = await c.query<QueueRow>(
    `SELECT source, source_id, attempts, last_error FROM memory.index_queue
     WHERE user_id = $1 ORDER BY source, source_id`,
    [user],
  );
  return res.rows;
}

export function readAs<T>(pool: pg.Pool, user: string, fn: (c: Db) => Promise<T>): Promise<T> {
  return withUserContext(pool, user, fn);
}

export async function waitBlocked(c: Db, pid: number): Promise<void> {
  for (let tries = 0; tries < 10_000; tries += 1) {
    const res = await c.query('SELECT 1 FROM pg_locks WHERE pid = $1 AND NOT granted', [pid]);
    if (res.rows.length > 0) return;
  }
  throw new Error('the backend never waited for a lock');
}

export interface Statement {
  tx: number;
  ctx: string | null;
  text: string;
  values: unknown[];
}

export interface Recorder {
  pool: pg.Pool;
  log: Statement[];
  events: string[];
  open: () => number;
}

export interface RecorderOptions {
  users: string[];
  before?: (text: string) => Promise<void>;
}

const CONTROL = new Set(['BEGIN', 'COMMIT', 'ROLLBACK']);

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

export function transactions(log: Statement[]): Statement[][] {
  const byTx = new Map<number, Statement[]>();
  for (const s of log) byTx.set(s.tx, [...(byTx.get(s.tx) ?? []), s]);
  return [...byTx.values()];
}

export const ENGINE_ROLE = 'memory_engine_retrieval_test';
export async function createEngineRole(c: Db): Promise<void> {
  await c.query(
    `CREATE ROLE ${ENGINE_ROLE} NOLOGIN IN ROLE memory_engine_reader, memory_engine_writer`,
  );
  await c.query(`GRANT ${ENGINE_ROLE} TO CURRENT_USER WITH INHERIT FALSE, SET TRUE`);
}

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

type WorldId =
  'user' | 'other' | 'agent' | 'peer' | 'thread' | 'elsewhere' | 'task' | 'subTask' | 'otherTask';
export type World = Record<WorldId, string> & { refs: Record<string, string> };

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
