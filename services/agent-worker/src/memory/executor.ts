/**
 * Worker-side execution of the `memory` tool. The Guard only decides (memory@ on internal:memory
 * is worker-executed); after an ALLOW the worker asks memory-engine's Retrieval service, always
 * scoped to the step's user, task and thread and to the step's own skill list.
 */
import { create } from '@bufbuild/protobuf';
import {
  MEMORY_TOOL_ID,
  SEARCH_UNAVAILABLE_TEXT,
  SearchInput,
  searchBringsOutsideContent,
} from '@magnet/api-contract/retrieval';
import { SearchRequestSchema } from '@magnet/guard-proto';
import type { SearchHit, SearchResponse } from '@magnet/guard-proto';
import type { ModelBlock } from '@magnet/runtime-contracts';
import { VM_OUTPUT_TAINT, wrapUntrusted } from '../activities/untrusted-output.js';
import { answerWithin } from '../brain/lookup.js';
import type { RetrievalClient } from './client.js';

/** Tool ref prefix of the first-party `memory` tool. */
export const MEMORY_TOOL_PREFIX = `${MEMORY_TOOL_ID}@`;
/** Deadline of one search, in milliseconds. */
export const SEARCH_DEADLINE_MS = 3_000;
const SEARCH_ACTION = 'search';
/** The `source` of a hit that is a stored conversation turn. */
const TURN_SOURCE = 'turn';
const UNKNOWN_ACTION_TEXT = 'invalid: unknown memory action';

type ToolResultBlock = Extract<ModelBlock, { type: 'tool_result' }>;

/** True for a tool ref of the `memory` tool. */
export function isMemoryTool(toolRef: string): boolean {
  return toolRef.startsWith(MEMORY_TOOL_PREFIX);
}

/** What runMemoryCall needs from the step. */
export interface MemoryStep {
  userId: string;
  taskId: string;
  threadId?: string;
  /** The step's label ledger: a hit read from a stored turn leaves its labels incomplete. */
  labels?: { incomplete: boolean } | undefined;
  /** Absent = every search answers SEARCH_UNAVAILABLE_TEXT. */
  retrievalClient?: RetrievalClient | undefined;
  /** Keys of the step's own skill list, sent as `only_refs`; absent = none. */
  skillKeys?: readonly string[] | undefined;
  logger?: { warn(obj: object, msg: string): void } | undefined;
}

/** A memory tool use: the call and the tool's action. */
export interface MemoryUse {
  toolUseId: string;
  modelName: string;
  input: unknown;
  action: string;
}

/**
 * The taint of a search result: the `web` taint when the named sources bring outside content or
 * any hit carries a taint of its own; none otherwise.
 * @param sources - the call's `sources`, as received.
 * @param hits - the hits the service answered.
 * @returns the taint labels of the result.
 */
export function searchTaint(sources: unknown, hits: readonly Pick<SearchHit, 'taint'>[]): string[] {
  const tainted = searchBringsOutsideContent(sources) || hits.some((h) => h.taint.length > 0);
  return tainted ? [VM_OUTPUT_TAINT] : [];
}

/** The service's answer, or undefined when it is unavailable, failed or missed the deadline. */
async function search(
  step: MemoryStep,
  client: RetrievalClient,
  input: SearchInput,
): Promise<SearchResponse | undefined> {
  const request = create(SearchRequestSchema, {
    ...{ userId: step.userId, taskId: step.taskId, threadId: step.threadId ?? '' },
    ...{ query: input.query, sources: input.sources, limit: input.limit },
    onlyRefs: [...(step.skillKeys ?? [])],
  });
  try {
    const res = await answerWithin(SEARCH_DEADLINE_MS, (signal) =>
      client.search(request, { signal }),
    );
    return res.unavailable ? undefined : res;
  } catch (err) {
    const reason = err instanceof Error ? err.message : typeof err;
    step.logger?.warn({ taskId: step.taskId, reason }, 'memory.search_failed');
    return undefined;
  }
}

/** The model-facing JSON of an answer: each result with its own `tainted` flag. */
function resultJson(res: SearchResponse): string {
  const results = res.hits.map((h) => ({
    ...{ source: h.source, title: h.title, snippet: h.snippet, ref: h.ref, at: h.at },
    tainted: h.taint.length > 0,
  }));
  return JSON.stringify({ results, unavailable_sources: res.unavailableSources });
}

/** The refusal of an input the schema rejects; it names the first rejected field. */
function refusalText(error: { issues: { path: PropertyKey[]; message: string }[] }): string {
  const issue = error.issues[0];
  const field = issue?.path.map(String).join('.') || 'input';
  return `invalid: ${field}: ${issue?.message ?? 'not accepted'}`;
}

/**
 * Run an ALLOWed memory tool use and shape its tool result. Only `search` runs; the ids sent come
 * from the step, never from the model. Every answer is wrapped as untrusted and carries the `web`
 * taint per {@link searchTaint}. No client, an `unavailable` answer, a failure or a missed
 * deadline answers SEARCH_UNAVAILABLE_TEXT, so the step goes on.
 * @param step - user, task, thread, skill keys, Retrieval client and logger of the step.
 * @param use - the tool use id, model name, model input and the tool's action.
 * @returns a tool_result block: the wrapped results as JSON, the fixed text, or an error.
 */
export async function runMemoryCall(
  step: MemoryStep,
  use: MemoryUse,
): Promise<{ result: ToolResultBlock }> {
  const block = { type: 'tool_result' as const, toolUseId: use.toolUseId };
  if (use.action !== SEARCH_ACTION) {
    return { result: { ...block, content: UNKNOWN_ACTION_TEXT, isError: true } };
  }
  const parsed = SearchInput.safeParse(use.input);
  if (!parsed.success) {
    return { result: { ...block, content: refusalText(parsed.error), isError: true } };
  }
  const client = step.retrievalClient;
  const res = client === undefined ? undefined : await search(step, client, parsed.data);
  if (res === undefined) {
    return { result: { ...block, content: SEARCH_UNAVAILABLE_TEXT, isError: false } };
  }
  const content = wrapUntrusted(use.modelName, resultJson(res));
  const taint = searchTaint(parsed.data.sources, res.hits);
  // A stored turn's labels may be incomplete and a hit does not say: its (empty) taint above is
  // then not proof of clean, so the round's reply is stored as incomplete.
  if (step.labels !== undefined && res.hits.some((h) => h.source === TURN_SOURCE)) {
    step.labels.incomplete = true;
  }
  return { result: { ...block, content, isError: false, ...(taint.length > 0 && { taint }) } };
}
