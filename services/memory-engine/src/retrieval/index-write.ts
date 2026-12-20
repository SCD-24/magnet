import type { Logger } from '@magnet/service-kit';
import { ulid } from 'ulid';
import { chunk, CHUNKER_VERSION, safeCut, sourceVersion } from './chunk.js';
import { loadSource } from './sources.js';
import type { Db, LoadedSource, SourceDocument, SourceLoader } from './sources.js';

export const MAX_ATTEMPTS = 5;
const TITLE_MAX_CHARS = 300;
const LAST_ERROR_MAX_CHARS = 100;
const PG_LOCK_NOT_AVAILABLE = '55P03';

export interface QueueItem {
  source: string;
  sourceId: string;
}

export type IndexOutcome = 'indexed' | 'skipped' | 'failed';

export interface IndexDeps {
  logger?: Pick<Logger, 'warn'>;
  load?: SourceLoader;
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
const OBJECT_STORE_ERROR = 'object_store';

type Applied = 'done' | 'stale' | 'retry';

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

export function errorLabel(error: unknown): string {
  const code = typeof error === 'object' && error !== null && 'code' in error ? error.code : null;
  const name = error instanceof Error ? error.name : 'error';
  return (typeof code === 'string' ? `pg:${code}` : name).slice(0, LAST_ERROR_MAX_CHARS);
}

async function recordFailure(c: Db, key: string[], label: string, deps: IndexDeps): Promise<void> {
  const res = await c.query<{ attempts: number }>(FAILED_SQL, [...key, label]);
  if (res.rows[0]?.attempts !== MAX_ATTEMPTS) return;
  const [userId, source, sourceId] = key;
  deps.logger?.warn(
    { event: 'retrieval.index.item_parked', userId, source, sourceId, error: label },
    'index item parked after repeated failures',
  );
}

async function apply(c: Db, key: string[], doc: LoadedSource, deps: IndexDeps): Promise<Applied> {
  if (doc === 'stale' || doc === 'retry') return doc;
  if (doc === 'gone') await c.query(FORGET_SQL, key);
  else await writeDocument(c, key, doc, deps.nextId ?? ulid);
  return 'done';
}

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
