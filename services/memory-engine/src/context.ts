import { Code, ConnectError } from '@connectrpc/connect';
import type { ConnectRouter, HandlerContext } from '@connectrpc/connect';
import { isUserUlid, SYSTEM_USER_ID, withUserContext } from '@magnet/db';
import { MemoryContext } from '@magnet/guard-proto';
import { requireCaller, spiffeId } from '@magnet/service-kit';
import type { Logger } from '@magnet/service-kit';
import type pg from 'pg';
import { z } from 'zod';
import type { RetrievalSettings } from './config.js';
import { safeCut } from './retrieval/chunk.js';
import { rankedItems } from './retrieval/context-rank.js';
import type { QueryVector } from './retrieval/context-rank.js';
import type { Embedder } from './retrieval/embed-client.js';
import { embedQuery } from './retrieval/embed-pass.js';
import { wantedModel } from './retrieval/embedding-model.js';
import { ensureUser } from './retrieval/index-run.js';
import { errorLabel } from './retrieval/index-write.js';
import { pinnedFor } from './retrieval/pins.js';
import type { PinnedDocMsg } from './retrieval/pins.js';

/** Default number of turns returned when max_turns is unset. */
export const DEFAULT_MAX_TURNS = 20;
/** Upper bound on max_turns. */
export const MAX_TURNS_CAP = 50;
/** Maximum memory items returned. */
export const MAX_MEMORY_ITEMS = 20;
/** Longest task text the ranking uses, in UTF-16 code units. */
export const MAX_QUERY_CHARS = 2000;
/** agent-runtime is the only caller of MemoryContext. */
export const CONTEXT_CALLERS = [spiffeId('agent-runtime')] as const;

export const ULID_PATTERN = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
const ulid = z.string().regex(ULID_PATTERN, 'must be a ULID');
const userIdSchema = z.string().superRefine((id, ctx) => {
  if (isUserUlid(id)) return;
  ctx.addIssue({
    code: 'custom',
    message: id === SYSTEM_USER_ID ? 'must be a user ULID' : 'must be a ULID',
  });
});
const requestSchema = z.object({ userId: userIdSchema, agentId: ulid, threadId: ulid });
/** The stored origin column; a malformed value reads as none: origin is display data only. */
const storedOrigin = z
  .array(z.object({ host: z.string(), firstSeen: z.string(), via: z.string() }))
  .catch([]);

interface TurnRow {
  role: string;
  content: string;
  created_at: Date;
  taint: string[];
  origin: unknown;
}

interface ItemRow {
  kind: string;
  content: string | null;
  scope: string;
}

interface Request {
  userId: string;
  agentId: string;
  threadId: string;
  maxTurns: number;
  query: string;
}

/** What ranking the memory items by the task's text needs; absent means the flag is off. */
export interface ContextDeps {
  /** The retrieval view of the configuration: the flag and the deployment's embedding model. */
  readonly retrieval: RetrievalSettings;
  /** The embedding client; undefined means the ranking is keyword-only. */
  readonly embedder: Embedder | undefined;
  readonly logger: Logger;
  /** Replaces rankedItems of retrieval/context-rank.ts (tests). */
  readonly rank?: typeof rankedItems;
  /** Replaces pinnedFor of retrieval/pins.ts (tests). */
  readonly pinned?: typeof pinnedFor;
}

/** One flagged build: the cut query, its vector, and whether a failure was logged already. */
interface Ranking {
  readonly deps: ContextDeps;
  readonly userId: string;
  readonly query: string;
  vector: QueryVector | undefined;
  failed: boolean;
}

const SAVEPOINT_SQL = 'SAVEPOINT context_rank';
const RELEASE_SQL = 'RELEASE SAVEPOINT context_rank';
const ROLLBACK_SQL = 'ROLLBACK TO SAVEPOINT context_rank';

function parseRequest(req: Request): z.infer<typeof requestSchema> & { limit: number } {
  const parsed = requestSchema.safeParse(req);
  if (!parsed.success) {
    throw new ConnectError(
      parsed.error.issues.map((i) => `${String(i.path[0])}: ${i.message}`).join('; '),
      Code.InvalidArgument,
    );
  }
  const requested = req.maxTurns > 0 ? req.maxTurns : DEFAULT_MAX_TURNS;
  return { ...parsed.data, limit: Math.min(requested, MAX_TURNS_CAP) };
}

async function selectTurns(c: pg.PoolClient, threadId: string, limit: number): Promise<TurnRow[]> {
  const res = await c.query<TurnRow>(
    `SELECT role, content, created_at, taint, origin FROM history.interaction_turn
     WHERE thread_id = $1 ORDER BY created_at DESC, (role = 'user') ASC, id DESC LIMIT $2`,
    [threadId, limit],
  );
  return res.rows.reverse();
}

async function selectItems(c: pg.PoolClient, agentId: string): Promise<ItemRow[]> {
  const res = await c.query<ItemRow>(
    `SELECT kind, content, scope FROM memory.memory_item
     WHERE trust = 'trusted'
       AND (scope IN ('team', 'profile') OR (scope = 'private' AND agent_id = $1))
     ORDER BY updated_at DESC LIMIT $2`,
    [agentId, MAX_MEMORY_ITEMS],
  );
  return res.rows;
}

/** Logs the first ranking failure of a build; the error's label only, never the query. */
function noteFailure(ranking: Ranking, err: unknown): void {
  if (ranking.failed) return;
  ranking.failed = true;
  const meta = { event: 'memory.context.rank_failed', error: errorLabel(err) };
  ranking.deps.logger.warn(meta, 'context ranking failed; memory items by recency');
}

/** The query's vector with the user's wanted model; undefined without a model or embedder. */
async function queryVector(pool: pg.Pool, ranking: Ranking): Promise<QueryVector | undefined> {
  const { deps, userId, query } = ranking;
  if (query === '' || deps.embedder === undefined) return undefined;
  const model = await withUserContext(pool, userId, (c) => wantedModel(c, userId, deps.retrieval));
  if (model === undefined) return undefined;
  const vector = await embedQuery(userId, query, { embedder: deps.embedder, model });
  return vector === undefined ? undefined : { model: model.name, vector };
}

/**
 * The ranking of a flagged build. The embedding call runs here, before the context transaction
 * opens; a failure leaves the ranking keyword-only.
 */
async function startRanking(
  pool: pg.Pool,
  deps: ContextDeps,
  userId: string,
  raw: string,
): Promise<Ranking> {
  const query = raw.slice(0, safeCut(raw, MAX_QUERY_CHARS));
  const ranking: Ranking = { deps, userId, query, vector: undefined, failed: false };
  try {
    ranking.vector = await queryVector(pool, ranking);
  } catch (err) {
    noteFailure(ranking, err);
  }
  return ranking;
}

/** Runs `fn` under a savepoint; a failure is rolled back to it, logged, and gives `fallback`. */
async function guarded<T>(
  c: pg.PoolClient,
  ranking: Ranking,
  fn: () => Promise<T>,
  fallback: T,
): Promise<T> {
  await c.query(SAVEPOINT_SQL);
  try {
    const value = await fn();
    await c.query(RELEASE_SQL);
    return value;
  } catch (err) {
    await c.query(ROLLBACK_SQL);
    noteFailure(ranking, err);
    return fallback;
  }
}

/**
 * The memory items: by recency with the flag off or without a query, else ranked by the query.
 * With the flag on the user is made indexed first. Any ranking failure falls back to recency.
 */
async function memoryItems(
  c: pg.PoolClient,
  agentId: string,
  ranking: Ranking | undefined,
): Promise<ItemRow[]> {
  if (ranking === undefined) return selectItems(c, agentId);
  await guarded(c, ranking, () => ensureUser(c, ranking.userId), undefined);
  if (ranking.query === '') return selectItems(c, agentId);
  const rank = ranking.deps.rank ?? rankedItems;
  const run = (): Promise<ItemRow[]> => rank(c, agentId, ranking.query, ranking.vector);
  return (await guarded(c, ranking, run, undefined)) ?? selectItems(c, agentId);
}

/**
 * The agent's pinned documents, read in their own transaction after the context one so that a
 * failed read never aborts the turns and memory items. A failure is logged by its label only,
 * never with pin text, and gives no pins: a context build never fails because of them.
 */
async function readPins(
  pool: pg.Pool,
  deps: ContextDeps,
  userId: string,
  agentId: string,
): Promise<PinnedDocMsg[]> {
  const pinned = deps.pinned ?? pinnedFor;
  try {
    return await withUserContext(pool, userId, (c) => pinned(c, agentId));
  } catch (err) {
    const meta = { event: 'memory.context.pins_failed', error: errorLabel(err) };
    deps.logger.warn(meta, 'pinned documents unreadable; none sent');
    return [];
  }
}

/**
 * The BuildContextResponse fields of a build; `pinned` is undefined exactly when the flag is off.
 * It is then left out, which the client reads as an empty list.
 */
function toResponse(
  turns: readonly TurnRow[],
  items: readonly ItemRow[],
  pinned: PinnedDocMsg[] | undefined,
) {
  return {
    turns: turns.map((t) => ({
      role: t.role,
      text: t.content,
      createdAt: t.created_at.toISOString(),
      taint: t.taint,
      origin: storedOrigin.parse(t.origin),
    })),
    memoryItems: items.map((i) => ({ kind: i.kind, content: i.content ?? '', scope: i.scope })),
    retrievalEnabled: pinned !== undefined,
    ...(pinned === undefined ? {} : { pinned }),
  };
}

/**
 * Build the MemoryContext RPC handlers (RLS-scoped per user; agent-runtime only).
 * @param pool - pg pool used for all queries.
 * @param deps - the retrieval settings, the embedding client and a logger; absent means the
 *   flag is off. With the flag on the agent's pinned documents come back with their taint.
 * @returns handler implementations for the MemoryContext service.
 */
export function createContextHandlers(pool: pg.Pool, deps?: ContextDeps) {
  return {
    async buildContext(req: Request, ctx: HandlerContext) {
      requireCaller(ctx, CONTEXT_CALLERS);
      const { userId, agentId, threadId, limit } = parseRequest(req);
      const flagged = deps?.retrieval.enabled === true ? deps : undefined;
      const ranking = flagged && (await startRanking(pool, flagged, userId, req.query));
      const [turns, items] = await withUserContext(pool, userId, async (c) => {
        const t = await selectTurns(c, threadId, limit);
        return [t, await memoryItems(c, agentId, ranking)] as const;
      });
      const pinned = flagged && (await readPins(pool, flagged, userId, agentId));
      return toResponse(turns, items, pinned);
    },
  };
}

/**
 * Register the MemoryContext service on a Connect router.
 * @param router - router to register on.
 * @param pool - pg pool backing the handlers.
 * @param deps - the retrieval deps; absent means the flag is off.
 */
export function registerContext(router: ConnectRouter, pool: pg.Pool, deps?: ContextDeps): void {
  router.service(MemoryContext, createContextHandlers(pool, deps));
}
