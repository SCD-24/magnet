/**
 * Indexing one queued source: its queue row, its document, its chunks.
 *
 * LOCK ORDER: the per-user advisory lock (taken by the caller, index-run.ts), then the source's
 * memory.index_queue row (FOR UPDATE SKIP LOCKED), then memory.index_chunk. The indexer never
 * locks a source row and never touches a chunk before the queue row. The triggers of 0187 touch
 * the same queue row before any chunk, so a source write never deadlocks with the indexer; it may
 * wait for at most one drain batch.
 */
import type { Logger } from '@magnet/service-kit';
import { ulid } from 'ulid';
import { chunk, CHUNKER_VERSION, safeCut, sourceVersion } from './chunk.js';
import { loadSource } from './sources.js';
import type { Db, LoadedSource, SourceDocument, SourceLoader } from './sources.js';

/** A queue row with this many failed attempts is no longer drained; the sweep resets it. */
export const MAX_ATTEMPTS = 5;
/** Longest title memory.index_chunk stores. */
const TITLE_MAX_CHARS = 300;
/** Longest last_error stored on a queue row. */
const LAST_ERROR_MAX_CHARS = 100;
/** SQLSTATE of lock_not_available: a lock timeout, which fails the user's run, not one item. */
const PG_LOCK_NOT_AVAILABLE = '55P03';

/** One queued source. */
export interface QueueItem {
  source: string;
  sourceId: string;
}

/** What indexOne did: wrote the chunks, found no queue row to hold, or recorded a failure. */
export type IndexOutcome = 'indexed' | 'skipped' | 'failed';

/** Optional dependencies of indexOne. */
export interface IndexDeps {
  logger?: Pick<Logger, 'warn'>;
  /** Reads the document of a source (default: loadSource). */
  load?: SourceLoader;
  /** Mints chunk ids (default: ulid). */
  nextId?: () => string;
}

const KEY = 'user_id = $1 AND source = $2 AND source_id = $3';
const LOCK_SQL = `SELECT queued_at FROM memory.index_queue
  WHERE ${KEY} AND attempts < $4 FOR UPDATE SKIP LOCKED`;
const DONE_SQL = `DELETE FROM memory.index_queue WHERE ${KEY}`;
const FAILED_SQL = `UPDATE memory.index_queue SET attempts = attempts + 1, last_error = $4
  WHERE ${KEY} RETURNING attempts`;
const STORED_SQL = `SELECT bool_and(source_version = $4) AS same FROM memory.index_chunk
  WHERE ${KEY}`;
const FORGET_SQL = `DELETE FROM memory.index_chunk WHERE ${KEY}`;
const INSERT_SQL = `INSERT INTO memory.index_chunk (id, user_id, source, source_id, chunk_no,
    agent_id, scope, thread_id, title, content, trust, taint, source_version, source_at, source_path,
    file_sha256)
  SELECT t.id, $1, $2, $3, t.chunk_no, $4, $5, $6, $7, t.content, $8, $9::text[], $10, $11, $12,
    $16
  FROM unnest($13::text[], $14::int[], $15::text[]) AS t(id, chunk_no, content)`;
/** last_error of a source whose bytes the object store did not deliver. */
const OBJECT_STORE_ERROR = 'object_store';

/** What is left to do once a source's document has been applied inside the savepoint. */
type Applied = 'done' | 'stale' | 'retry';

/**
 * Version of a whole document: a hash of everything a chunk row stores about its source, plus
 * the chunker version. A change of scope, agent, thread, trust or taint alone gives a new version.
 * A file's sha256 is hashed only when the document has one.
 * @param doc - the source document.
 * @returns the lowercase hex digest.
 */
export function documentVersion(doc: SourceDocument): string {
  const parts = [
    String(CHUNKER_VERSION),
    doc.agentId ?? '',
    doc.scope,
    doc.threadId ?? '',
    doc.trust,
    JSON.stringify(doc.taint),
    doc.title,
    doc.text,
    doc.sourcePath ?? '',
  ];
  if (doc.fileSha256 !== undefined) parts.push(doc.fileSha256);
  return sourceVersion(parts);
}

/**
 * Replaces the source's chunks (embedding NULL) unless every stored chunk has this version. A
 * document with a path and no text gets one chunk holding only its path.
 */
async function writeDocument(
  c: Db,
  key: string[],
  doc: SourceDocument,
  nextId: () => string,
): Promise<void> {
  const version = documentVersion(doc);
  const stored = await c.query<{ same: boolean | null }>(STORED_SQL, [...key, version]);
  if (stored.rows[0]?.same === true) return;
  await c.query(FORGET_SQL, key);
  const { chunks } = chunk(doc.text === '' ? (doc.sourcePath ?? '') : doc.text);
  if (chunks.length === 0) return;
  const title = doc.title.slice(0, safeCut(doc.title, TITLE_MAX_CHARS));
  const row = [doc.agentId, doc.scope, doc.threadId ?? null, title, doc.trust, doc.taint];
  const ids = chunks.map(() => nextId());
  const numbers = chunks.map((_, i) => i);
  const tail = [version, doc.at, doc.sourcePath ?? null, ids, numbers, chunks];
  await c.query(INSERT_SQL, [...key, ...row, ...tail, doc.fileSha256 ?? null]);
}

/**
 * A short label of a failure, safe to store and log: the SQLSTATE or the error's class name,
 * never its message, which may quote content.
 * @param error - what was thrown.
 * @returns `pg:<SQLSTATE>` or the class name.
 */
export function errorLabel(error: unknown): string {
  const code = typeof error === 'object' && error !== null && 'code' in error ? error.code : null;
  const name = error instanceof Error ? error.name : 'error';
  return (typeof code === 'string' ? `pg:${code}` : name).slice(0, LAST_ERROR_MAX_CHARS);
}

/** Counts the failed attempt on the queue row, which stays; logs once when it stops being drained. */
async function recordFailure(c: Db, key: string[], label: string, deps: IndexDeps): Promise<void> {
  const res = await c.query<{ attempts: number }>(FAILED_SQL, [...key, label]);
  if (res.rows[0]?.attempts !== MAX_ATTEMPTS) return;
  const [userId, source, sourceId] = key;
  deps.logger?.warn(
    { event: 'retrieval.index.item_parked', userId, source, sourceId, error: label },
    'index item parked after repeated failures',
  );
}

/** Deletes the chunks of a `gone` source or replaces those of a changed one, inside the savepoint. */
async function apply(c: Db, key: string[], doc: LoadedSource, deps: IndexDeps): Promise<Applied> {
  if (doc === 'stale' || doc === 'retry') return doc;
  if (doc === 'gone') await c.query(FORGET_SQL, key);
  else await writeDocument(c, key, doc, deps.nextId ?? ulid);
  return 'done';
}

/**
 * Ends the savepoint of an applied source: `retry` rolls back to it and counts an attempt,
 * `stale` releases it and leaves the queue row untouched, `done` releases it and deletes the row.
 */
async function finish(c: Db, key: string[], next: Applied, deps: IndexDeps): Promise<IndexOutcome> {
  if (next === 'retry') {
    await c.query('ROLLBACK TO SAVEPOINT index_one');
    await recordFailure(c, key, OBJECT_STORE_ERROR, deps);
    return 'failed';
  }
  await c.query('RELEASE SAVEPOINT index_one');
  if (next === 'stale') return 'skipped';
  await c.query(DONE_SQL, key);
  return 'indexed';
}

/**
 * Indexes one queued source in the caller's transaction, in the LOCK ORDER. It first takes the
 * source's queue row FOR UPDATE SKIP LOCKED: no row means the item is done, its source was
 * deleted, a source write holds it right now, or it failed MAX_ATTEMPTS times; the item is
 * skipped and a later run sees it. Holding the row is what a concurrent source write waits on.
 * Inside a SAVEPOINT it then reads the document as a new statement, so it reads what committed
 * before the lock was granted, and deletes the chunks of a `gone` source or replaces the chunks
 * of a changed one. Last it deletes the queue row: a source write that waited on the lock queues
 * the source again, or leaves its tombstone, after this transaction commits. A `stale` source
 * keeps its queue row with no attempt counted and is skipped; a `retry` source counts an attempt
 * with last_error `object_store`. A failure inside the
 * SAVEPOINT is rolled back to it, counted on the queue row with a short label and never rethrown,
 * except a lock timeout, which is the caller's failure.
 * @param c - a client inside the user's transaction (app.user_id set, advisory lock held).
 * @param userId - the user of that transaction.
 * @param item - the queued source.
 * @param deps - optional logger, source loader and id source.
 * @returns what was done with the item.
 */
export async function indexOne(
  c: Db,
  userId: string,
  item: QueueItem,
  deps: IndexDeps = {},
): Promise<IndexOutcome> {
  const key = [userId, item.source, item.sourceId];
  const held = await c.query(LOCK_SQL, [...key, MAX_ATTEMPTS]);
  if (held.rows.length === 0) return 'skipped';
  await c.query('SAVEPOINT index_one');
  let next: Applied;
  try {
    const doc = await (deps.load ?? loadSource)(c, item.source, item.sourceId);
    next = await apply(c, key, doc, deps);
  } catch (error) {
    await c.query('ROLLBACK TO SAVEPOINT index_one');
    const label = errorLabel(error);
    if (label === `pg:${PG_LOCK_NOT_AVAILABLE}`) throw error;
    await recordFailure(c, key, label, deps);
    return 'failed';
  }
  return finish(c, key, next, deps);
}
