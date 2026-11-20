/**
 * Hybrid search over the retrieval index: a keyword leg and, with a query vector, a vector leg,
 * both under the scope rule of scope.ts, fused by reciprocal rank. Runs on the caller's
 * withUserContext client, so row-level security keeps every query inside one user.
 */
import { CANDIDATES_PER_LEG } from '@magnet/api-contract/retrieval';
import type { RetrievalSource } from '@magnet/api-contract/retrieval';
import { fuse, orTerms, snippet } from './rank.js';
import type { Fused } from './rank.js';
import { bind, INDEX_SOURCE, scopeSql } from './scope.js';
import type { AttachmentRef } from './scope.js';
import type { Db } from './sources.js';

/** Most hits one source item contributes to a result. */
export const MAX_HITS_PER_SOURCE = 2;

/** One search, already validated. `agentId` is the caller's agent, derived from its task. */
export interface SearchQuery {
  readonly agentId: string;
  readonly threadId: string;
  readonly query: string;
  readonly sources: readonly RetrievalSource[];
  readonly limit: number;
  /** The skill keys the caller may search; empty means no skill. */
  readonly onlyRefs: readonly string[];
  /** Whether the files tool lets the caller's agent address the shared root. */
  readonly sharedAllowed: boolean;
  /** The attachments the files tool accepts for the calling task. */
  readonly attachments: readonly AttachmentRef[];
  /** Name of the user's wanted embedding model; the vector leg reads only its vectors. */
  readonly embeddingModel?: string | undefined;
}

/** One search result. `source` is the public source name. */
export interface Hit {
  source: RetrievalSource;
  title: string;
  snippet: string;
  ref: string;
  at: string;
  taint: string[];
  score: number;
}

interface Row {
  id: string;
  source: string;
  source_id: string;
  thread_id: string | null;
  title: string;
  content: string;
  taint: string[];
  source_at: Date;
  source_path: string | null;
}

type Candidate = Row & { at: string };

const COLUMNS = 'id, source, source_id, thread_id, title, content, taint, source_at, source_path';
const OWN = `user_id = current_setting('app.user_id', true)`;

/** The keyword leg: any of the terms, best cover-density rank first. */
const keywordSql = (scope: string): string => `SELECT ${COLUMNS} FROM memory.index_chunk,
    (SELECT to_tsquery('simple', string_agg(quote_literal(t), ' | ')) AS q
     FROM unnest($terms::text[]) AS t) AS query
  WHERE ${OWN} AND content_tsv @@ query.q AND ${scope}
  ORDER BY ts_rank_cd(content_tsv, query.q) DESC, source_at DESC, id
  LIMIT $candidates::int`;

/** The vector leg: the vectors of one model, of the query's dimension, nearest first. */
const vectorSql = (scope: string): string => `SELECT ${COLUMNS} FROM memory.index_chunk
  WHERE ${OWN} AND embedding_model = $model::text AND embedding IS NOT NULL
    AND vector_dims(embedding) = vector_dims($vector::vector) AND ${scope}
  ORDER BY embedding <=> $vector::vector, source_at DESC, id
  LIMIT $candidates::int`;

/** The public name of each index source. */
const PUBLIC_SOURCE = new Map<string, RetrievalSource>(
  (Object.entries(INDEX_SOURCE) as [RetrievalSource, string][]).map(([name, index]) => [
    index,
    name,
  ]),
);

/** Runs one leg and returns its rows, best first. */
async function leg(c: Db, sql: string, named: Record<string, unknown>): Promise<Candidate[]> {
  const { text, values } = bind(sql, named);
  const res = await c.query<Row>(text, values);
  return res.rows.map((row) => ({ ...row, at: row.source_at.toISOString() }));
}

/** The best rows in order, at most MAX_HITS_PER_SOURCE per source item, cut to `limit`. */
function topRows(rows: Fused<Candidate>[], limit: number): Fused<Candidate>[] {
  const taken = new Map<string, number>();
  const kept: Fused<Candidate>[] = [];
  for (const row of rows) {
    if (kept.length >= limit) break;
    const key = `${row.source}:${row.source_id}`;
    const count = taken.get(key) ?? 0;
    if (count >= MAX_HITS_PER_SOURCE) continue;
    taken.set(key, count + 1);
    kept.push(row);
  }
  return kept;
}

/**
 * A turn is referred to as `<thread id>/<turn id>`, a file by its full path; a memory item by its
 * id, a skill by its key.
 */
function refOf(row: Candidate): string {
  if (row.source === 'turn') return `${row.thread_id ?? ''}/${row.source_id}`;
  return row.source === 'file' ? (row.source_path ?? row.source_id) : row.source_id;
}

/** The hit of one fused row. */
function toHit(row: Fused<Candidate>, terms: string[]): Hit {
  return {
    source: PUBLIC_SOURCE.get(row.source) ?? 'files',
    title: row.title,
    snippet: snippet(row.content, terms),
    ref: refOf(row),
    at: row.at,
    taint: row.taint,
    score: row.score,
  };
}

/**
 * Search the user's index for one caller.
 * @param c - a client inside withUserContext of the caller's user.
 * @param req - the validated search; its agent comes from callerScope, never from the model.
 * @param queryVector - the query's vector with the user's wanted model; without it (or without
 *   `req.embeddingModel`) the search is keyword-only.
 * @returns at most `req.limit` hits, best first, none outside the scope rule.
 */
export async function search(c: Db, req: SearchQuery, queryVector?: number[]): Promise<Hit[]> {
  const terms = orTerms(req.query);
  const scope = scopeSql(req.sources, req.onlyRefs.length > 0);
  const named = {
    agent: req.agentId,
    thread: req.threadId,
    only_refs: [...req.onlyRefs],
    shared_allowed: req.sharedAllowed,
    att_paths: req.attachments.map((a) => a.path),
    att_shas: req.attachments.map((a) => a.sha256),
    terms,
    candidates: CANDIDATES_PER_LEG,
    model: req.embeddingModel,
    vector: queryVector === undefined ? undefined : `[${queryVector.join(',')}]`,
  };
  const keyword = terms.length === 0 ? [] : await leg(c, keywordSql(scope), named);
  const useVector = queryVector !== undefined && req.embeddingModel !== undefined;
  const vector = useVector ? await leg(c, vectorSql(scope), named) : [];
  return topRows(fuse(keyword, vector), req.limit).map((row) => toHit(row, terms));
}
