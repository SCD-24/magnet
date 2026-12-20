import { CANDIDATES_PER_LEG } from '@magnet/api-contract/retrieval';
import type { RetrievalSource } from '@magnet/api-contract/retrieval';
import { fuse, orTerms, snippet } from './rank.js';
import type { Fused } from './rank.js';
import { bind, INDEX_SOURCE, scopeSql } from './scope.js';
import type { AttachmentRef } from './scope.js';
import type { Db } from './sources.js';

export const MAX_HITS_PER_SOURCE = 2;

export interface SearchQuery {
  readonly agentId: string;
  readonly threadId: string;
  readonly query: string;
  readonly sources: readonly RetrievalSource[];
  readonly limit: number;
  readonly onlyRefs: readonly string[];
  readonly sharedAllowed: boolean;
  readonly attachments: readonly AttachmentRef[];
  readonly embeddingModel?: string | undefined;
}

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

const keywordSql = (scope: string): string => `SELECT ${COLUMNS} FROM memory.index_chunk,
    (SELECT to_tsquery('simple', string_agg(quote_literal(t), ' | ')) AS q
     FROM unnest($terms::text[]) AS t) AS query
  WHERE ${OWN} AND content_tsv @@ query.q AND ${scope}
  ORDER BY ts_rank_cd(content_tsv, query.q) DESC, source_at DESC, id
  LIMIT $candidates::int`;

const vectorSql = (scope: string): string => `SELECT ${COLUMNS} FROM memory.index_chunk
  WHERE ${OWN} AND embedding_model = $model::text AND embedding IS NOT NULL
    AND vector_dims(embedding) = vector_dims($vector::vector) AND ${scope}
  ORDER BY embedding <=> $vector::vector, source_at DESC, id
  LIMIT $candidates::int`;

const PUBLIC_SOURCE = new Map<string, RetrievalSource>(
  (Object.entries(INDEX_SOURCE) as [RetrievalSource, string][]).map(([name, index]) => [
    index,
    name,
  ]),
);

async function leg(c: Db, sql: string, named: Record<string, unknown>): Promise<Candidate[]> {
  const { text, values } = bind(sql, named);
  const res = await c.query<Row>(text, values);
  return res.rows.map((row) => ({ ...row, at: row.source_at.toISOString() }));
}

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

function refOf(row: Candidate): string {
  if (row.source === 'turn') return `${row.thread_id ?? ''}/${row.source_id}`;
  return row.source === 'file' ? (row.source_path ?? row.source_id) : row.source_id;
}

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
