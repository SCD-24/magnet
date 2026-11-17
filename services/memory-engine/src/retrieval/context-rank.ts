/**
 * The memory items of the automatic context, ranked by relevance to the task's text: the visible
 * set of selectItems in context.ts (the scope rule of memory), each item scored by the fused
 * keyword and vector rank of its index chunks. Runs on the caller's withUserContext client, so
 * row-level security keeps every query inside one user.
 */
import { MAX_MEMORY_ITEMS } from '../context.js';
import { fuse, orTerms } from './rank.js';
import type { Ranked } from './rank.js';
import type { Db } from './sources.js';

/** Most visible items one ranking reads, newest first. */
export const MAX_VISIBLE_ITEMS = 500;

/** One memory item of the context. */
export interface ContextItem {
  kind: string;
  content: string | null;
  scope: string;
}

/** The query's vector and the index name of the model that made it. */
export interface QueryVector {
  readonly model: string;
  readonly vector: number[];
}

type VisibleRow = ContextItem & { id: string };

/** The rule of selectItems in context.ts: trusted, and shared or the caller's own. */
const VISIBLE_SQL = `SELECT id, kind, content, scope FROM memory.memory_item
  WHERE trust = 'trusted'
    AND (scope IN ('team', 'profile') OR (scope = 'private' AND agent_id = $1))
  ORDER BY updated_at DESC, id LIMIT $2`;
const OWN = `user_id = current_setting('app.user_id', true) AND source = 'memory'`;
/** The keyword leg: items whose chunks match any term, best chunk's cover-density rank first. */
const KEYWORD_SQL = `SELECT source_id AS id FROM memory.index_chunk,
    (SELECT to_tsquery('simple', string_agg(quote_literal(t), ' | ')) AS q
     FROM unnest($2::text[]) AS t) AS query
  WHERE ${OWN} AND source_id = ANY($1::text[]) AND content_tsv @@ query.q
  GROUP BY source_id
  ORDER BY max(ts_rank_cd(content_tsv, query.q)) DESC, source_id`;
/** The vector leg: items with vectors of the query's model and dimension, nearest chunk first. */
const VECTOR_SQL = `SELECT source_id AS id FROM memory.index_chunk
  WHERE ${OWN} AND source_id = ANY($1::text[]) AND embedding_model = $2::text
    AND embedding IS NOT NULL AND vector_dims(embedding) = vector_dims($3::vector)
  GROUP BY source_id
  ORDER BY min(embedding <=> $3::vector), source_id`;

/** Runs one leg and returns its items, best first. */
async function leg(c: Db, sql: string, values: unknown[]): Promise<Ranked[]> {
  const res = await c.query<{ id: string }>(sql, values);
  return res.rows.map((row) => ({ id: row.id, at: '' }));
}

/** Each item's fused score; an item in neither leg has none. */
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

/**
 * The context's memory items, most relevant to `query` first. The visible set is selectItems'
 * (at most MAX_VISIBLE_ITEMS, newest first); an item scores the fused keyword and vector rank of
 * its index chunks, 0 without chunks or without a match. Ordered by score, then updated_at
 * (newest first), then id.
 * @param c - a client inside withUserContext of the caller's user.
 * @param agentId - the calling agent; its private items are visible, no other agent's.
 * @param query - the task's text, already cut; never logged or stored.
 * @param queryVector - the query's vector and its model; without it the ranking is keyword-only.
 * @returns at most MAX_MEMORY_ITEMS items.
 */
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
  // A stable sort: equal scores keep the visible order (updated_at DESC, id).
  const ordered = [...visible].sort((a, b) => (scored.get(b.id) ?? 0) - (scored.get(a.id) ?? 0));
  return ordered
    .slice(0, MAX_MEMORY_ITEMS)
    .map(({ kind, content, scope }) => ({ kind, content, scope }));
}
