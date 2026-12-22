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

export const MEMORY_TOOL_PREFIX = `${MEMORY_TOOL_ID}@`;
export const SEARCH_DEADLINE_MS = 3_000;
const SEARCH_ACTION = 'search';
const TURN_SOURCE = 'turn';
const UNKNOWN_ACTION_TEXT = 'invalid: unknown memory action';

type ToolResultBlock = Extract<ModelBlock, { type: 'tool_result' }>;

export function isMemoryTool(toolRef: string): boolean {
  return toolRef.startsWith(MEMORY_TOOL_PREFIX);
}

export interface MemoryStep {
  userId: string;
  taskId: string;
  threadId?: string;
  labels?: { incomplete: boolean; unreadable?: boolean } | undefined;
  retrievalClient?: RetrievalClient | undefined;
  skillKeys?: readonly string[] | undefined;
  logger?: { warn(obj: object, msg: string): void } | undefined;
}

export interface MemoryUse {
  toolUseId: string;
  modelName: string;
  input: unknown;
  action: string;
}

export function searchTaint(sources: unknown, hits: readonly Pick<SearchHit, 'taint'>[]): string[] {
  const tainted = searchBringsOutsideContent(sources) || hits.some((h) => h.taint.length > 0);
  return tainted ? [VM_OUTPUT_TAINT] : [];
}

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

function resultJson(res: SearchResponse): string {
  const results = res.hits.map((h) => ({
    ...{ source: h.source, title: h.title, snippet: h.snippet, ref: h.ref, at: h.at },
    tainted: h.taint.length > 0,
  }));
  return JSON.stringify({ results, unavailable_sources: res.unavailableSources });
}

function refusalText(error: { issues: { path: PropertyKey[]; message: string }[] }): string {
  const issue = error.issues[0];
  const field = issue?.path.map(String).join('.') || 'input';
  return `invalid: ${field}: ${issue?.message ?? 'not accepted'}`;
}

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
  if (step.labels !== undefined && res.hits.some((h) => h.source === TURN_SOURCE)) {
    step.labels.incomplete = true;
    step.labels.unreadable = true;
  }
  return { result: { ...block, content, isError: false, ...(taint.length > 0 && { taint }) } };
}
