/**
 * Source reads of the indexer: the document of one memory item, turn or custom skill.
 *
 * Every read is a plain SELECT with NO row lock. memory-engine's roles hold only SELECT on
 * history.interaction_turn and runtime.user_skills, and every row lock (FOR KEY SHARE included)
 * needs UPDATE on the table, so a locking read is refused. What makes a concurrent delete safe is
 * the queue-row lock of indexOne (index-write.ts). Each read names the user of the transaction
 * (app.user_id) next to row-level security.
 */
import type pg from 'pg';

/** The one database capability the indexer needs: run a statement in the caller's transaction. */
export type Db = Pick<pg.ClientBase, 'query'>;

/** Scope of an index chunk (memory.index_chunk.scope). */
export type ChunkScope =
  'private' | 'team' | 'profile' | 'thread' | 'all_agents' | 'agent_folder' | 'shared' | 'upload';

/** Trust of an index chunk. */
export type ChunkTrust = 'trusted' | 'untrusted';

/** What the indexer chunks for one source row. */
export interface SourceDocument {
  agentId: string | null;
  scope: ChunkScope;
  threadId?: string | null;
  trust: ChunkTrust;
  taint: string[];
  title: string;
  text: string;
  /** The source's own time, for recency. */
  at: Date;
  /** Full path of a file source; unset for memory items, turns and skills. */
  sourcePath?: string;
  /** The sha256 of a file source's bytes; unset for memory items, turns and skills. */
  fileSha256?: string;
}

/**
 * A source document; `gone` when the source row does not exist or is never indexed; `stale` when
 * the source changed after its document was prepared (it stays queued); `retry` when its document
 * could not be prepared (the attempt is counted).
 */
export type LoadedSource = SourceDocument | 'gone' | 'stale' | 'retry';

/** Reads the document of one source row. */
export type SourceLoader = (c: Db, source: string, sourceId: string) => Promise<LoadedSource>;

/**
 * The sources backfilled and swept: each one's name, its id column and its rows of the user
 * `$1` (alias `s`), ready for a further `AND`. Built-in skills are never indexed.
 */
export const SOURCE_ROWS: ReadonlyArray<readonly [source: string, id: string, from: string]> = [
  ['memory', 'id', 'memory.memory_item s WHERE s.user_id = $1::text'],
  ['turn', 'id', 'history.interaction_turn s WHERE s.user_id = $1::text'],
  ['skill', 'key', 'runtime.user_skills s WHERE s.user_id = $1::text AND s.builtin = false'],
];

/** Taint of an untrusted memory item: its content came from outside. */
const UNTRUSTED_MEMORY_TAINT = ['web'];

/** The label a turn of unknown taint completeness carries (the Guard's only label, as the summary's). */
const UNTRUSTED_TURN_TAINT = 'web';

const MEMORY_SQL = `SELECT agent_id, scope, trust, kind, content, updated_at
  FROM memory.memory_item
  WHERE id = $1::text AND user_id = current_setting('app.user_id', true)`;
const TURN_SQL = `SELECT agent_id, thread_id, role, content, taint, taint_complete, created_at
  FROM history.interaction_turn
  WHERE id = $1::text AND user_id = current_setting('app.user_id', true)`;
const SKILL_SQL = `SELECT key, name, description, instructions, scope_agent_id, updated_at
  FROM runtime.user_skills
  WHERE key = $1::text AND user_id = current_setting('app.user_id', true) AND builtin = false`;

interface MemoryRow {
  agent_id: string | null;
  scope: ChunkScope;
  trust: ChunkTrust;
  kind: string;
  content: string | null;
  updated_at: Date;
}

interface TurnRow {
  agent_id: string | null;
  thread_id: string;
  role: string;
  content: string;
  taint: string[];
  /** The row's taint_complete; null (a row from before the column) reads as not complete. */
  taint_complete: boolean | null;
  created_at: Date;
}

interface SkillRow {
  key: string;
  name: string;
  description: string;
  instructions: string;
  scope_agent_id: string | null;
  updated_at: Date;
}

/** A memory item keeps its own scope and trust; an untrusted one is tainted. */
async function loadMemory(c: Db, id: string): Promise<LoadedSource> {
  const row = (await c.query<MemoryRow>(MEMORY_SQL, [id])).rows[0];
  if (!row) return 'gone';
  return {
    agentId: row.agent_id,
    scope: row.scope,
    trust: row.trust,
    taint: row.trust === 'untrusted' ? [...UNTRUSTED_MEMORY_TAINT] : [],
    title: row.kind,
    text: row.content ?? '',
    at: row.updated_at,
  };
}

/**
 * The taint of an indexed turn. A turn whose `taint_complete` is not true (false, or null for a row
 * from before the column) may be missing labels, so its empty or short `taint` does not show it is
 * clean: it carries `web` whatever its labels say. A complete turn keeps exactly its own labels.
 */
export function turnTaint(taint: readonly string[], taintComplete: boolean | null): string[] {
  if (taintComplete === true || taint.includes(UNTRUSTED_TURN_TAINT)) return [...taint];
  return [...taint, UNTRUSTED_TURN_TAINT];
}

/** A turn belongs to its thread; it is untrusted exactly when its taint, as {@link turnTaint}, is not empty. */
async function loadTurn(c: Db, id: string): Promise<LoadedSource> {
  const row = (await c.query<TurnRow>(TURN_SQL, [id])).rows[0];
  if (!row) return 'gone';
  const taint = turnTaint(row.taint, row.taint_complete);
  return {
    agentId: row.agent_id,
    scope: 'thread',
    threadId: row.thread_id,
    trust: taint.length > 0 ? 'untrusted' : 'trusted',
    taint,
    title: row.role,
    text: row.content,
    at: row.created_at,
  };
}

/** A custom skill; a built-in one is `gone`: built-ins are always listed and never searched. */
async function loadSkill(c: Db, key: string): Promise<LoadedSource> {
  const row = (await c.query<SkillRow>(SKILL_SQL, [key])).rows[0];
  if (!row) return 'gone';
  return {
    agentId: row.scope_agent_id,
    scope: row.scope_agent_id === null ? 'all_agents' : 'private',
    trust: 'trusted',
    taint: [],
    title: row.name,
    text: [row.key, row.name, row.description, row.instructions].join('\n'),
    at: row.updated_at,
  };
}

const LOADERS = new Map<string, (c: Db, sourceId: string) => Promise<LoadedSource>>([
  ['memory', loadMemory],
  ['turn', loadTurn],
  ['skill', loadSkill],
]);

/**
 * Reads the document of one source row with a plain SELECT and no row lock.
 * @param c - a client inside the user's transaction (app.user_id set).
 * @param source - `memory`, `turn` or `skill`.
 * @param sourceId - the memory item id, the turn id or the skill key.
 * @returns the document, or `gone` for a missing row, a built-in skill or an unknown source.
 */
export async function loadSource(c: Db, source: string, sourceId: string): Promise<LoadedSource> {
  const load = LOADERS.get(source);
  return load ? load(c, sourceId) : 'gone';
}
