import { create } from '@bufbuild/protobuf';
import { SEARCH_UNAVAILABLE_TEXT } from '@magnet/api-contract/retrieval';
import { SearchHitSchema, SearchResponseSchema } from '@magnet/guard-proto';
import type { SearchRequest, SearchResponse } from '@magnet/guard-proto';
import type { MessageInitShape } from '@bufbuild/protobuf';
import type { RunAgentStepInput } from '@magnet/runtime-contracts';
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { toolContext } from '../activities/step-context.js';
import { base } from '../activities/step-harness.js';
import type { ActivityDeps } from '../activities/step.js';
import { VM_OUTPUT_TAINT, wrapUntrusted } from '../activities/untrusted-output.js';
import { isWorkerExecutedTool } from '../activities/worker-tools.js';
import type { RetrievalClient } from './client.js';
import { isMemoryTool, runMemoryCall, SEARCH_DEADLINE_MS, searchTaint } from './executor.js';
import type { MemoryStep } from './executor.js';

const vectors = JSON.parse(
  readFileSync(
    new URL('../../../../packages/api-contract/src/retrieval-taint.vectors.json', import.meta.url),
    'utf8',
  ),
) as { name: string; sources?: unknown; outside: boolean }[];

const hit = (taint: string[] = []) =>
  create(SearchHitSchema, {
    ...{ source: 'memory', title: 't', snippet: 's', ref: 'r', at: '2026-01-01T00:00:00Z' },
    ...{ taint, score: 1 },
  });

/** A fake Retrieval client that answers `res` (or never answers) and records each request. */
function fakeClient(res: MessageInitShape<typeof SearchResponseSchema> | 'never' = {}) {
  const search = vi.fn<
    (req: SearchRequest, opts?: { signal?: AbortSignal }) => Promise<SearchResponse>
  >(() =>
    res === 'never'
      ? new Promise<SearchResponse>(() => undefined)
      : Promise.resolve(create(SearchResponseSchema, res)),
  );
  return { client: { search } as unknown as RetrievalClient, search };
}

const step = (client?: RetrievalClient): MemoryStep => ({
  ...{ userId: 'user-step', taskId: 'task-step', threadId: 'thread-step' },
  skillKeys: ['own-skill'],
  ...(client === undefined ? {} : { retrievalClient: client }),
});
const use = (input: unknown, action = 'search') => ({
  ...{ toolUseId: 'tu1', modelName: 'memory__search', action, input },
});
const query = { query: 'q', sources: ['memory'] };

describe('memory tool identity', () => {
  it('is a worker-executed tool', () => {
    expect(isMemoryTool('memory@1:search')).toBe(true);
    expect(isWorkerExecutedTool('memory@1:search')).toBe(true);
    expect(isMemoryTool('memoryx@1:search')).toBe(false);
  });
});

describe('runMemoryCall request', () => {
  it('sends the ids of the step and the model query, sources and limit', async () => {
    const { client, search } = fakeClient();
    const input = { query: 'q', sources: ['memory', 'history'], limit: 3 };
    await runMemoryCall(step(client), use(input));
    expect(search.mock.calls[0]?.[0]).toMatchObject({
      ...{ userId: 'user-step', taskId: 'task-step', threadId: 'thread-step' },
      ...{ query: 'q', sources: ['memory', 'history'], limit: 3, onlyRefs: ['own-skill'] },
    });
  });

  it.each(['user_id', 'task_id', 'only_refs', 'skills'])(
    'refuses a planted %s key without a call',
    async (key) => {
      const { client, search } = fakeClient();
      const { result } = await runMemoryCall(step(client), use({ ...query, [key]: ['x'] }));
      expect(result.isError).toBe(true);
      expect(search).not.toHaveBeenCalled();
    },
  );

  it('sends the limited list of a sub-agent step, and none without a list', async () => {
    const { client, search } = fakeClient();
    const deps = { retrievalClient: client } as unknown as ActivityDeps;
    const gate = () => Promise.resolve(false);
    const skill = (key: string) => ({ key, name: key, description: '' });
    const subAgent = { depth: 1, maxDepth: 2, tools: [{ tool_id: 'skills', actions: ['read'] }] };
    const context: RunAgentStepInput['context'] = {
      ...base.context,
      subAgent,
      skills: [skill('g')],
    };
    await runMemoryCall(toolContext(deps, { ...base, context }, gate), use(query));
    await runMemoryCall(toolContext(deps, base, gate), use(query));
    expect(search.mock.calls.map((c) => c[0].onlyRefs)).toEqual([['g'], []]);
  });

  it('refuses a bad input naming the field, without a call', async () => {
    const { client, search } = fakeClient();
    const { result } = await runMemoryCall(step(client), use({ query: 'q', sources: [] }));
    expect(result).toMatchObject({ isError: true, content: expect.stringContaining('sources') });
    expect(search).not.toHaveBeenCalled();
  });

  it('refuses an unknown action without a call', async () => {
    const { client, search } = fakeClient();
    const { result } = await runMemoryCall(step(client), use(query, 'write'));
    expect(result).toMatchObject({ isError: true, content: 'invalid: unknown memory action' });
    expect(search).not.toHaveBeenCalled();
  });
});

describe('runMemoryCall result', () => {
  it('wraps every answer as untrusted, with each result flagged on its own', async () => {
    const { client } = fakeClient({ hits: [hit(), hit(['web'])], unavailableSources: ['files'] });
    const { result } = await runMemoryCall(step(client), use(query));
    const results = [false, true].map((tainted) => ({
      ...{ source: 'memory', title: 't', snippet: 's', ref: 'r', at: '2026-01-01T00:00:00Z' },
      tainted,
    }));
    const raw = JSON.stringify({ results, unavailable_sources: ['files'] });
    expect(result.content).toBe(wrapUntrusted('memory__search', raw));
    expect(result.isError).toBe(false);
  });

  it.each([
    ['history with clean hits', ['history'], [hit()], [VM_OUTPUT_TAINT]],
    ['memory with a tainted hit', ['memory'], [hit(['web'])], [VM_OUTPUT_TAINT]],
    ['memory and skills with clean hits', ['memory', 'skills'], [hit()], undefined],
  ])('taints %s per the rule', async (_name, sources, hits, taint) => {
    const { client } = fakeClient({ hits });
    const { result } = await runMemoryCall(step(client), use({ query: 'q', sources }));
    expect(result.taint).toEqual(taint);
  });

  it.each(vectors)('decides the shared taint case "$name"', (v) => {
    expect(searchTaint(v.sources, [])).toEqual(v.outside ? [VM_OUTPUT_TAINT] : []);
  });
});

describe('runMemoryCall unavailable', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  const unavailable = { content: SEARCH_UNAVAILABLE_TEXT, isError: false };

  it('answers the fixed text without a client', async () => {
    const { result } = await runMemoryCall(step(), use(query));
    expect(result).toMatchObject(unavailable);
  });

  it('answers the fixed text for an unavailable answer', async () => {
    const { client } = fakeClient({ unavailable: true, hits: [hit()] });
    expect((await runMemoryCall(step(client), use(query))).result).toMatchObject(unavailable);
  });

  it('answers the fixed text when the call fails', async () => {
    const search = vi.fn(() => Promise.reject(new Error('down')));
    const client = { search } as unknown as RetrievalClient;
    expect((await runMemoryCall(step(client), use(query))).result).toMatchObject(unavailable);
  });

  it('answers the fixed text and aborts the call at the deadline', async () => {
    vi.useFakeTimers();
    const { client, search } = fakeClient('never');
    const pending = runMemoryCall(step(client), use(query));
    await vi.advanceTimersByTimeAsync(SEARCH_DEADLINE_MS);
    expect((await pending).result).toMatchObject(unavailable);
    expect(search.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
  });
});

describe('runMemoryCall and the step labels', () => {
  const turnHit = () =>
    create(SearchHitSchema, {
      ...{ source: 'turn', title: 't', snippet: 's', ref: 'r', at: '2026-01-01T00:00:00Z' },
      ...{ taint: [], score: 1 },
    });

  it('a hit from a stored turn leaves the step labels incomplete, though it carries no taint', async () => {
    const labels = { incomplete: false };
    const { client } = fakeClient({ hits: [turnHit()] });
    await runMemoryCall({ ...step(client), labels }, use(query));
    expect(labels.incomplete).toBe(true);
  });

  it('a hit from a memory item does not', async () => {
    const labels = { incomplete: false };
    const { client } = fakeClient({ hits: [hit()] });
    await runMemoryCall({ ...step(client), labels }, use(query));
    expect(labels.incomplete).toBe(false);
  });
});
