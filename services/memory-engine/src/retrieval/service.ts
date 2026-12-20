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

export const RETRIEVAL_CALLERS = [spiffeId('agent-worker'), spiffeId('agent-runtime')] as const;

export interface RetrievalDeps {
  readonly retrieval: RetrievalSettings;
  readonly embedder: Embedder | undefined;
  readonly store?: SharedFilesStore;
  readonly callerScope?: typeof callerScope;
  readonly search?: typeof search;
}

export interface SearchReq {
  userId: string;
  taskId: string;
  threadId: string;
  query: string;
  sources: string[];
  limit: number;
  onlyRefs: string[];
}

export interface SearchRes {
  unavailable: boolean;
  hits: Hit[];
  unavailableSources: string[];
}

function parse(req: SearchReq): SearchInput {
  if (!isUserUlid(req.userId)) throw invalidArgument('user_id must be a user ULID');
  checkId('task_id', req.taskId);
  checkId('thread_id', req.threadId);
  const parsed = SearchInput.safeParse({
    query: req.query,
    sources: req.sources,
    ...(req.limit === 0 ? {} : { limit: req.limit }),
  });
  if (parsed.success) return parsed.data;
  const fields = [...new Set(parsed.error.issues.map((i) => String(i.path[0])))];
  throw invalidArgument(`invalid search input: ${fields.join(', ')}`);
}

function split(
  sources: readonly RetrievalSource[],
  deps: RetrievalDeps,
): [RetrievalSource[], RetrievalSource[]] {
  const can = (s: RetrievalSource): boolean => s !== 'files' || deps.store !== undefined;
  return [sources.filter(can), sources.filter((s) => !can(s))];
}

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
  const vector = await embedQuery(req.userId, input.query, { embedder: deps.embedder, model });
  const query = {
    agentId: caller.agentId,
    threadId: req.threadId,
    query: input.query,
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

export function createRetrievalHandlers(pool: pg.Pool, deps: RetrievalDeps) {
  return {
    async search(req: SearchReq, ctx: HandlerContext): Promise<SearchRes> {
      requireCaller(ctx, RETRIEVAL_CALLERS);
      return runSearch(pool, deps, req);
    },
  };
}

export function registerRetrieval(router: ConnectRouter, pool: pg.Pool, deps: RetrievalDeps): void {
  router.service(Retrieval, createRetrievalHandlers(pool, deps));
}
