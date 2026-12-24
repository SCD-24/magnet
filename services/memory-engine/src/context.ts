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
import { selectTurns } from './thread-turns.js';
import type { TurnRow } from './thread-turns.js';

export const DEFAULT_MAX_TURNS = 20;
export const MAX_TURNS_CAP = 50;
export const MAX_MEMORY_ITEMS = 20;
export const MAX_QUERY_CHARS = 2000;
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
const storedOrigin = z
  .array(z.object({ host: z.string(), firstSeen: z.string(), via: z.string() }))
  .catch([]);

interface ItemRow {
  kind: string;
  content: string | null;
  scope: string;
}

interface DecisionRow {
  id: string;
  text: string;
  taint: string[];
  source: string;
  created_at: Date;
}

interface Request {
  userId: string;
  agentId: string;
  threadId: string;
  maxTurns: number;
  query: string;
}

export interface ContextDeps {
  readonly retrieval: RetrievalSettings;
  readonly embedder: Embedder | undefined;
  readonly logger: Logger;
  readonly rank?: typeof rankedItems;
  readonly pinned?: typeof pinnedFor;
}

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
const DECISIONS_SAVEPOINT_SQL = 'SAVEPOINT context_decisions';
const DECISIONS_RELEASE_SQL = 'RELEASE SAVEPOINT context_decisions';
const DECISIONS_ROLLBACK_SQL = 'ROLLBACK TO SAVEPOINT context_decisions';
const SELECT_DECISIONS = `SELECT id, text, taint, source, created_at FROM runtime.decision_record
  WHERE user_id = current_setting('app.user_id', true) AND thread_id = $1
    AND (agent_id = $2 OR (agent_id IS NULL AND source = 'user'))
  ORDER BY created_at, id LIMIT 50`;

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

function noteFailure(ranking: Ranking, err: unknown): void {
  if (ranking.failed) return;
  ranking.failed = true;
  const meta = { event: 'memory.context.rank_failed', error: errorLabel(err) };
  ranking.deps.logger.warn(meta, 'context ranking failed; memory items by recency');
}

async function queryVector(pool: pg.Pool, ranking: Ranking): Promise<QueryVector | undefined> {
  const { deps, userId, query } = ranking;
  if (query === '' || deps.embedder === undefined) return undefined;
  const model = await withUserContext(pool, userId, (c) => wantedModel(c, userId, deps.retrieval));
  if (model === undefined) return undefined;
  const vector = await embedQuery(userId, query, { embedder: deps.embedder, model });
  return vector === undefined ? undefined : { model: model.name, vector };
}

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

async function selectDecisions(
  c: pg.PoolClient,
  logger: Logger | undefined,
  agentId: string,
  threadId: string,
): Promise<DecisionRow[]> {
  await c.query(DECISIONS_SAVEPOINT_SQL);
  try {
    const res = await c.query<DecisionRow>(SELECT_DECISIONS, [threadId, agentId]);
    await c.query(DECISIONS_RELEASE_SQL);
    return res.rows;
  } catch (err) {
    await c.query(DECISIONS_ROLLBACK_SQL);
    const meta = { event: 'memory.context.decisions_failed', error: errorLabel(err) };
    logger?.warn(meta, 'decision records unreadable; none sent');
    return [];
  }
}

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

function toResponse(
  turns: readonly TurnRow[],
  items: readonly ItemRow[],
  decisions: readonly DecisionRow[],
  pinned: PinnedDocMsg[] | undefined,
) {
  return {
    turns: turns.map((t) => ({
      role: t.role,
      text: t.content,
      createdAt: t.created_at.toISOString(),
      taint: t.taint,
      taintComplete: t.taint_complete === true,
      origin: storedOrigin.parse(t.origin),
      ...(t.agent_id ? { agentId: t.agent_id } : {}),
    })),
    memoryItems: items.map((i) => ({ kind: i.kind, content: i.content ?? '', scope: i.scope })),
    decisions: decisions.map((d) => ({
      id: d.id,
      text: d.text,
      createdAt: d.created_at.toISOString(),
      taint: d.taint,
      source: d.source,
    })),
    retrievalEnabled: pinned !== undefined,
    ...(pinned === undefined ? {} : { pinned }),
  };
}

export function createContextHandlers(pool: pg.Pool, deps?: ContextDeps) {
  return {
    async buildContext(req: Request, ctx: HandlerContext) {
      requireCaller(ctx, CONTEXT_CALLERS);
      const { userId, agentId, threadId, limit } = parseRequest(req);
      const flagged = deps?.retrieval.enabled === true ? deps : undefined;
      const ranking = flagged && (await startRanking(pool, flagged, userId, req.query));
      const [turns, items, decisions] = await withUserContext(pool, userId, async (c) => {
        const t = await selectTurns(c, agentId, threadId, limit);
        const m = await memoryItems(c, agentId, ranking);
        return [t, m, await selectDecisions(c, deps?.logger, agentId, threadId)] as const;
      });
      const pinned = flagged && (await readPins(pool, flagged, userId, agentId));
      return toResponse(turns, items, decisions, pinned);
    },
  };
}

export function registerContext(router: ConnectRouter, pool: pg.Pool, deps?: ContextDeps): void {
  router.service(MemoryContext, createContextHandlers(pool, deps));
}
