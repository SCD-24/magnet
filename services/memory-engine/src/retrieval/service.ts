/**
 * The Retrieval service: one search on behalf of a task. Only agent-worker and agent-runtime may
 * call it. The caller's agent is read from the task id in SQL; only_refs is passed on exactly as
 * the caller sent it. No error carries the query.
 */
import type { ConnectRouter, HandlerContext } from '@connectrpc/connect';
import { SearchInput } from '@magnet/api-contract/retrieval';
import type { RetrievalSource } from '@magnet/api-contract/retrieval';
import { isUserUlid, withUserContext } from '@magnet/db';
import type { SharedFilesStore } from '@magnet/db';
import { Retrieval } from '@magnet/guard-proto';
import { invalidArgument, requireCaller, spiffeId } from '@magnet/service-kit';
import type pg from 'pg';
import { checkId } from '../brain-lookup.js';
import type { RetrievalSettings } from '../config.js';
import type { Embedder } from './embed-client.js';
import { embedQuery } from './embed-pass.js';
import { wantedModel } from './embedding-model.js';
import type { WantedModel } from './embedding-model.js';
import { callerScope } from './scope.js';
import type { CallerScope } from './scope.js';
import { search } from './search.js';
import type { Hit } from './search.js';

/** agent-worker and agent-runtime are the only callers of Retrieval. */
export const RETRIEVAL_CALLERS = [spiffeId('agent-worker'), spiffeId('agent-runtime')] as const;

/** What the Retrieval handlers need from the process. */
export interface RetrievalDeps {
  /** The retrieval view of the configuration: the flag and the deployment's embedding model. */
  readonly retrieval: RetrievalSettings;
  /** The embedding client; undefined means every search is keyword-only. */
  readonly embedder: Embedder | undefined;
  /** The shared-files object store; undefined when it is not configured. */
  readonly store?: SharedFilesStore;
  /** Replaces callerScope of scope.ts (tests). */
  readonly callerScope?: typeof callerScope;
  /** Replaces search of search.ts (tests). */
  readonly search?: typeof search;
}

/** The fields of platform.v1.SearchRequest the handler reads. */
export interface SearchReq {
  userId: string;
  taskId: string;
  threadId: string;
  query: string;
  sources: string[];
  limit: number;
  onlyRefs: string[];
}

/** The fields of platform.v1.SearchResponse. */
export interface SearchRes {
  unavailable: boolean;
  hits: Hit[];
  unavailableSources: string[];
}

/** Checks the ids and the search input; the message names the bad fields, never their values. */
function parse(req: SearchReq): SearchInput {
  if (!isUserUlid(req.userId)) throw invalidArgument('user_id must be a user ULID');
  checkId('task_id', req.taskId);
  checkId('thread_id', req.threadId);
  const parsed = SearchInput.safeParse({
    query: req.query,
    sources: req.sources,
    // An unset int32 arrives as 0: the contract's default applies.
    ...(req.limit === 0 ? {} : { limit: req.limit }),
  });
  if (parsed.success) return parsed.data;
  const fields = [...new Set(parsed.error.issues.map((i) => String(i.path[0])))];
  throw invalidArgument(`invalid search input: ${fields.join(', ')}`);
}

/** The requested sources this service can search, and those it cannot: `files` needs the store. */
function split(
  sources: readonly RetrievalSource[],
  deps: RetrievalDeps,
): [RetrievalSource[], RetrievalSource[]] {
  const can = (s: RetrievalSource): boolean => s !== 'files' || deps.store !== undefined;
  return [sources.filter(can), sources.filter((s) => !can(s))];
}

/** Who asks and the user's wanted embedding model, read in one short transaction. */
function readCaller(
  pool: pg.Pool,
  deps: RetrievalDeps,
  req: SearchReq,
): Promise<[CallerScope, WantedModel | undefined]> {
  const scopeOf = deps.callerScope ?? callerScope;
  return withUserContext(pool, req.userId, async (c) => {
    const caller = await scopeOf(c, req.taskId);
    return [caller, await wantedModel(c, req.userId, deps.retrieval)];
  });
}

async function runSearch(pool: pg.Pool, deps: RetrievalDeps, req: SearchReq): Promise<SearchRes> {
  if (!deps.retrieval.enabled) return { unavailable: true, hits: [], unavailableSources: [] };
  const input = parse(req);
  const [caller, model] = await readCaller(pool, deps, req);
  const [sources, unavailableSources] = split(input.sources, deps);
  if (sources.length === 0) return { unavailable: false, hits: [], unavailableSources };
  // The embedding call runs before the search transaction opens, never inside it.
  const vector = await embedQuery(req.userId, input.query, { embedder: deps.embedder, model });
  const query = {
    agentId: caller.agentId,
    threadId: req.threadId,
    query: input.query,
    // The full list, so a search that names `files` is never read as trusted-only.
    sources: input.sources,
    limit: input.limit,
    onlyRefs: req.onlyRefs,
    sharedAllowed: caller.sharedAllowed,
    attachments: caller.attachments,
    embeddingModel: model?.name,
  };
  const run = deps.search ?? search;
  const hits = await withUserContext(pool, req.userId, (c) => run(c, query, vector));
  return { unavailable: false, hits, unavailableSources };
}

/**
 * Build the Retrieval RPC handlers (RLS-scoped per user; agent-worker and agent-runtime only).
 * @param pool - pg pool used for all queries.
 * @param deps - the retrieval settings and the embedding client.
 * @returns handler implementations for the Retrieval service.
 */
export function createRetrievalHandlers(pool: pg.Pool, deps: RetrievalDeps) {
  return {
    async search(req: SearchReq, ctx: HandlerContext): Promise<SearchRes> {
      requireCaller(ctx, RETRIEVAL_CALLERS);
      return runSearch(pool, deps, req);
    },
  };
}

/**
 * Register the Retrieval service on a Connect router.
 * @param router - router to register on.
 * @param pool - pg pool backing the handlers.
 * @param deps - the retrieval settings and the embedding client.
 */
export function registerRetrieval(router: ConnectRouter, pool: pg.Pool, deps: RetrievalDeps): void {
  router.service(Retrieval, createRetrievalHandlers(pool, deps));
}
