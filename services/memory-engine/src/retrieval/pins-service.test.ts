import { Code, ConnectError, createContextValues } from '@connectrpc/connect';
import type { HandlerContext } from '@connectrpc/connect';
import { peerSpiffeId, spiffeId } from '@magnet/service-kit';
import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import type { RetrievalSettings } from '../config.js';
import { recordingStore } from './files-harness.js';
import { pinsHandlers } from './pins-service.js';

const USER = '01HZZZZZZZZZZZZZZZZZZZZZZZ';
const AGENT = '01HYYYYYYYYYYYYYYYYYYYYYYY';
const PIN = '01HXXXXXXXXXXXXXXXXXXXXXXX';

/** A pool that records every statement and answers each with no rows. */
function fakePool(): { pool: pg.Pool; statements: string[] } {
  const statements: string[] = [];
  const client = {
    query: (text: string) => {
      statements.push(text);
      return Promise.resolve({ rows: [], rowCount: 0 });
    },
    release: () => undefined,
  };
  return { pool: { connect: () => Promise.resolve(client) } as unknown as pg.Pool, statements };
}

const settings = (enabled: boolean): RetrievalSettings => ({
  enabled,
  intervalMs: 0,
  embeddingModel: { provider: 'openai', model: 'embed-small' },
  gatewayUrl: 'http://gateway',
});

const ctxOf = (peer: string): HandlerContext =>
  ({ values: createContextValues().set(peerSpiffeId, peer) }) as HandlerContext;

const errorOf = (p: Promise<unknown>): Promise<ConnectError> =>
  p.then(
    () => {
      throw new Error('expected a rejection');
    },
    (e: unknown) => ConnectError.from(e),
  );

/** One call of each gated handler. */
function gatedCalls(handlers: ReturnType<typeof pinsHandlers>, ctx: HandlerContext) {
  const agent = { userId: USER, agentId: AGENT };
  const pin = { ...agent, pinId: PIN };
  return [
    handlers.listPins(agent, ctx),
    handlers.createPin(
      { ...agent, source: { case: 'text', value: { title: 't', text: 'x' } } },
      ctx,
    ),
    handlers.createPin({ ...agent, source: { case: 'path', value: 'notes/a.txt' } }, ctx),
    handlers.setPinTrusted({ ...pin, trusted: true }, ctx),
    handlers.refreshPin(pin, ctx),
    handlers.deletePin(pin, ctx),
  ];
}

describe('KnowledgeAdmin pin handlers', () => {
  it('refuses a caller that is not platform-api, before any query or fetch', async () => {
    const { pool, statements } = fakePool();
    const store = recordingStore();
    const handlers = pinsHandlers(pool, settings(true), { store });
    for (const peer of ['agent-worker', 'agent-runtime', 'memory-engine']) {
      const ctx = ctxOf(spiffeId(peer));
      const calls = [
        ...gatedCalls(handlers, ctx),
        handlers.deleteAgentPins({ userId: USER, agentId: AGENT }, ctx),
      ];
      for (const call of calls) expect((await errorOf(call)).code).toBe(Code.PermissionDenied);
    }
    expect([statements, store.calls]).toEqual([[], []]);
  });

  it('answers retrieval_off before any query while the flag is off', async () => {
    const { pool, statements } = fakePool();
    const store = recordingStore();
    const handlers = pinsHandlers(pool, settings(false), { store });
    for (const call of gatedCalls(handlers, ctxOf(spiffeId('platform-api')))) {
      const err = await errorOf(call);
      expect([err.code, err.rawMessage]).toEqual([Code.FailedPrecondition, 'retrieval_off']);
    }
    expect([statements, store.calls]).toEqual([[], []]);
  });

  it('removes an agent pins with the flag off', async () => {
    const { pool, statements } = fakePool();
    const handlers = pinsHandlers(pool, settings(false), { store: undefined });
    const req = { userId: USER, agentId: AGENT };
    expect(await handlers.deleteAgentPins(req, ctxOf(spiffeId('platform-api')))).toEqual({});
    expect(statements.some((s) => s.startsWith('DELETE FROM memory.agent_pin'))).toBe(true);
  });

  it('refuses ids that are not ULIDs and a create without a source', async () => {
    const { pool, statements } = fakePool();
    const handlers = pinsHandlers(pool, settings(true), { store: undefined });
    const api = ctxOf(spiffeId('platform-api'));
    const bad = [
      handlers.listPins({ userId: USER, agentId: '../x' }, api),
      handlers.deleteAgentPins({ userId: 'nope', agentId: AGENT }, api),
      handlers.deletePin({ userId: USER, agentId: AGENT, pinId: 'p' }, api),
      handlers.createPin({ userId: USER, agentId: AGENT, source: { case: undefined } }, api),
    ];
    for (const call of bad) expect((await errorOf(call)).code).toBe(Code.InvalidArgument);
    expect(statements).toEqual([]);
  });
});
