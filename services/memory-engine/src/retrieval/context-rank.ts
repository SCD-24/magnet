import { MAX_MEMORY_ITEMS } from '../context.js';
import { fuse, orTerms } from './rank.js';
import type { Ranked } from './rank.js';
import type { Db } from './sources.js';

export const MAX_VISIBLE_ITEMS = 500;

export interface ContextItem {
  kind: string;
  content: string | null;
  scope: string;
}

export interface QueryVector {
  readonly model: string;
  readonly vector: number[];
}

type VisibleRow = ContextItem & { id: string };

const VISIBLE_SQL = `SELECT id, kind, content, scope FROM memory.memory_item
  WHERE trust = 'trusted'
    AND (scope IN ('team', 'profile') OR (scope = 'private' AND agent_id = $1))
  ORDER BY updated_at DESC, id LIMIT $2`;
const OWN = `user_id = current_setting('app.user_id', true) AND source = 'memory'`;
const KEYWORD_SQL = `SELECT source_id AS id FROM memory.index_chunk,
    (SELECT to_tsquery('simple', string_agg(quote_literal(t), ' | ')) AS q
     FROM unnest($2::text[]) AS t) AS query
  WHERE ${OWN} AND source_id = ANY($1::text[]) AND content_tsv @@ query.q
  GROUP BY source_id
  ORDER BY max(ts_rank_cd(content_tsv, query.q)) DESC, source_id`;
const VECTOR_SQL = `SELECT source_id AS id FROM memory.index_chunk
  WHERE ${OWN} AND source_id = ANY($1::text[]) AND embedding_model = $2::text
    AND embedding IS NOT NULL AND vector_dims(embedding) = vector_dims($3::vector)
  GROUP BY source_id
  ORDER BY min(embedding <=> $3::vector), source_id`;

async function leg(c: Db, sql: string, values: unknown[]): Promise<Ranked[]> {
  const res = await c.query<{ id: string }>(sql, values);
  return res.rows.map((row) => ({ id: row.id, at: '' }));
}

async function scores(
  c: Db,
  ids: string[],
  query: string,
  queryVector: QueryVector | undefined,
): Promise<Map<string, number>> {
  const terms = orTerms(query);
  const keyword = terms.length === 0 ? [] : await leg(c, KEYWORD_SQL, [ids, terms]);
  const vector =
    queryVector === undefined
      ? []
      : await leg(c, VECTOR_SQL, [ids, queryVector.model, `[${queryVector.vector.join(',')}]`]);
  return new Map(fuse(keyword, vector).map((row) => [row.id, row.score]));
}

export async function rankedItems(
  c: Db,
  agentId: string,
  query: string,
  queryVector?: QueryVector,
): Promise<ContextItem[]> {
  const visible = (await c.query<VisibleRow>(VISIBLE_SQL, [agentId, MAX_VISIBLE_ITEMS])).rows;
  if (visible.length === 0) return [];
  const scored = await scores(
    c,
    visible.map((row) => row.id),
    query,
    queryVector,
  );
  const ordered = [...visible].sort((a, b) => (scored.get(b.id) ?? 0) - (scored.get(a.id) ?? 0));
  return ordered
    .slice(0, MAX_MEMORY_ITEMS)
    .map(({ kind, content, scope }) => ({ kind, content, scope }));
}
