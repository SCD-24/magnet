import { Code, ConnectError, createContextValues } from '@connectrpc/connect';
import type { HandlerContext } from '@connectrpc/connect';
import { SEARCH_LIMIT_DEFAULT } from '@magnet/api-contract/retrieval';
import { peerSpiffeId, spiffeId } from '@magnet/service-kit';
import type pg from 'pg';
import { describe, expect, it, vi } from 'vitest';
import type { RetrievalSettings } from '../config.js';
import { recordingStore } from './files-harness.js';
import type { callerScope as callerScopeFn } from './scope.js';
import type { search as searchFn } from './search.js';
import { createRetrievalHandlers, RETRIEVAL_CALLERS } from './service.js';
import type { RetrievalDeps, SearchReq } from './service.js';

const USER = '01HZZZZZZZZZZZZZZZZZZZZZZZ';
const TASK = '01HYYYYYYYYYYYYYYYYYYYYYYY';
const THREAD = '01HXXXXXXXXXXXXXXXXXXXXXXX';
const PARENT_AGENT = '01HWWWWWWWWWWWWWWWWWWWWWWW';
const SECRET_QUERY = 'where is the harbour key';
const ATTACHMENTS = [{ path: `uploads/${THREAD}/a.txt`, sha256: 'a'.repeat(64) }];
const FILES = { sharedAllowed: true, attachments: ATTACHMENTS };

/** A pool whose client answers every statement with no rows (no retrieval_setting row). */
function fakePool(): { pool: pg.Pool; statements: string[] } {
  const statements: string[] = [];
  const client = {
    query: (text: string) => {
      statements.push(text);
      return Promise.resolve({ rows: [] });
    },
    release: () => undefined,
  };
  return { pool: { connect: () => Promise.resolve(client) } as unknown as pg.Pool, statements };
}

const settings = (enabled: boolean): RetrievalSettings => ({
  enabled,
  intervalMs: 0,
  embeddingModel: undefined,
  gatewayUrl: undefined,
});

const ctxOf = (peer: string | undefined): HandlerContext =>
  ({ values: createContextValues().set(peerSpiffeId, peer) }) as HandlerContext;
const worker = ctxOf(spiffeId('agent-worker'));

const request = (over: Partial<SearchReq> = {}): SearchReq => ({
  userId: USER,
  taskId: TASK,
  threadId: THREAD,
  query: SECRET_QUERY,
  sources: ['memory', 'skills'],
  limit: 0,
  onlyRefs: [],
  ...over,
});

function setup(over: Partial<RetrievalDeps> = {}) {
  const { pool, statements } = fakePool();
  const callerScope = vi.fn<typeof callerScopeFn>(() =>
    Promise.resolve({ agentId: PARENT_AGENT, subAgent: false, ...FILES }),
  );
  const search = vi.fn<typeof searchFn>(() => Promise.resolve([]));
  const embed = vi.fn();
  const deps = { retrieval: settings(true), embedder: { embed }, callerScope, search, ...over };
  return { handlers: createRetrievalHandlers(pool, deps), callerScope, search, embed, statements };
}

const errorOf = (p: Promise<unknown>): Promise<ConnectError> =>
  p.then(
    () => {
      throw new Error('expected a rejection');
    },
    (e: unknown) => ConnectError.from(e),
  );

describe('Retrieval.Search', () => {
  it('serves agent-worker and agent-runtime and refuses every other peer', async () => {
    expect(RETRIEVAL_CALLERS).toEqual([spiffeId('agent-worker'), spiffeId('agent-runtime')]);
    for (const peer of RETRIEVAL_CALLERS) {
      const { handlers, search } = setup();
      await expect(handlers.search(request(), ctxOf(peer))).resolves.toMatchObject({ hits: [] });
      expect(search).toHaveBeenCalledTimes(1);
    }
    for (const peer of [spiffeId('platform-api'), undefined]) {
      const { handlers, callerScope, statements } = setup();
      const error = await errorOf(handlers.search(request(), ctxOf(peer)));
      expect(error.code).toBe(Code.PermissionDenied);
      expect(callerScope).not.toHaveBeenCalled();
      expect(statements).toEqual([]);
    }
  });

  it('answers unavailable while the flag is off, before reading anything', async () => {
    const { handlers, callerScope, search, statements } = setup({ retrieval: settings(false) });
    const res = await handlers.search(request({ userId: 'not-an-id' }), worker);
    expect(res).toEqual({ unavailable: true, hits: [], unavailableSources: [] });
    expect(callerScope).not.toHaveBeenCalled();
    expect(search).not.toHaveBeenCalled();
    expect(statements).toEqual([]);
  });

  it('refuses a task callerScope does not know with task_unknown', async () => {
    const callerScope = vi.fn(() =>
      Promise.reject(new ConnectError('task_unknown', Code.NotFound)),
    );
    const { handlers, search, embed } = setup({ callerScope });
    const error = await errorOf(handlers.search(request(), worker));
    expect([error.code, error.rawMessage]).toEqual([Code.NotFound, 'task_unknown']);
    expect(search).not.toHaveBeenCalled();
    expect(embed).not.toHaveBeenCalled();
  });

  it("searches a sub-agent's task as its parent's agent, with its own only_refs", async () => {
    const callerScope = vi.fn(() =>
      Promise.resolve({
        agentId: PARENT_AGENT,
        subAgent: true,
        sharedAllowed: false,
        attachments: [],
      }),
    );
    const { handlers, search } = setup({ callerScope });
    const res = await handlers.search(request({ onlyRefs: ['frozen-skill'], limit: 3 }), worker);
    expect(res).toEqual({ unavailable: false, hits: [], unavailableSources: [] });
    expect(callerScope).toHaveBeenCalledWith(expect.anything(), TASK);
    expect(search).toHaveBeenCalledWith(
      expect.anything(),
      {
        agentId: PARENT_AGENT,
        threadId: THREAD,
        query: SECRET_QUERY,
        sources: ['memory', 'skills'],
        limit: 3,
        onlyRefs: ['frozen-skill'],
        sharedAllowed: false,
        attachments: [],
        embeddingModel: undefined,
      },
      undefined,
    );
  });

  it('passes an empty only_refs on as empty and applies the default limit', async () => {
    const { handlers, search } = setup();
    await handlers.search(request(), worker);
    expect(search.mock.calls[0]?.[1]).toMatchObject({ onlyRefs: [], limit: SEARCH_LIMIT_DEFAULT });
  });

  it('lists files as unavailable without a store and searches the other sources', async () => {
    const { handlers, search } = setup();
    const both = await handlers.search(request({ sources: ['memory', 'files'] }), worker);
    expect(both.unavailableSources).toEqual(['files']);
    expect(search.mock.calls[0]?.[1]).toMatchObject({ sources: ['memory', 'files'] });
    const only = await handlers.search(request({ sources: ['files'] }), worker);
    expect(only).toEqual({ unavailable: false, hits: [], unavailableSources: ['files'] });
    expect(search).toHaveBeenCalledTimes(1);
  });

  it("searches files with a store, within the caller's files scope", async () => {
    const { handlers, search } = setup({ store: recordingStore() });
    const res = await handlers.search(request({ sources: ['files'] }), worker);
    expect(res).toEqual({ unavailable: false, hits: [], unavailableSources: [] });
    expect(search.mock.calls[0]?.[1]).toMatchObject({ sources: ['files'], ...FILES });
  });

  it('refuses bad ids and bad input without echoing the query', async () => {
    const bad: Partial<SearchReq>[] = [
      { userId: 'nope' },
      { taskId: 'nope' },
      { threadId: '' },
      { sources: [] },
      { sources: ['memory', 'memory'] },
      { sources: ['other'] },
      { limit: 21 },
      { query: `${SECRET_QUERY} ${'x'.repeat(500)}` },
    ];
    for (const over of bad) {
      const { handlers, callerScope } = setup();
      const error = await errorOf(handlers.search(request(over), worker));
      expect(error.code).toBe(Code.InvalidArgument);
      expect(error.message).not.toContain('harbour');
      expect(callerScope).not.toHaveBeenCalled();
    }
  });
});
