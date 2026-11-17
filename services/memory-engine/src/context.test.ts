import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Code, ConnectError, createContextValues } from '@connectrpc/connect';
import type { HandlerContext } from '@connectrpc/connect';
import { peerSpiffeId, spiffeId } from '@magnet/service-kit';
import type pg from 'pg';
import { createContextHandlers } from './context.js';
import { startContextHarness, unique } from './context-harness.js';
import type { ContextHarness } from './context-harness.js';

let h: ContextHarness;

beforeAll(async () => {
  h = await startContextHarness();
});

afterAll(async () => {
  await h.close();
});

describe('BuildContext validation', () => {
  it.each(['userId', 'agentId', 'threadId'] as const)('rejects invalid %s', async (field) => {
    const req = { userId: unique(), agentId: unique(), threadId: unique(), [field]: 'bad' };
    const err = await h.client.buildContext(req).catch((e: unknown) => e);
    expect(ConnectError.from(err).code).toBe(Code.InvalidArgument);
  });
});

describe('Q4: BuildContext system user id', () => {
  it('rejects the all-zero user id as InvalidArgument', async () => {
    const req = { userId: '0'.repeat(26), agentId: unique(), threadId: unique() };
    const err = await h.client.buildContext(req).catch((e: unknown) => e);
    expect(ConnectError.from(err).code).toBe(Code.InvalidArgument);
  });
});

describe('BuildContext caller check', () => {
  /** A pool whose every query returns no rows. */
  const pool = {
    connect: () =>
      Promise.resolve({ query: () => Promise.resolve({ rows: [] }), release: () => {} }),
  } as unknown as pg.Pool;
  const handlers = createContextHandlers(pool);
  const ctxOf = (peer: string): HandlerContext =>
    ({ values: createContextValues().set(peerSpiffeId, peer) }) as HandlerContext;
  const req = { userId: unique(), agentId: unique(), threadId: unique(), maxTurns: 0, query: '' };

  it.each(['agent-worker', 'platform-api'])('refuses %s with caller_not_allowed', async (peer) => {
    const err = ConnectError.from(
      await handlers.buildContext(req, ctxOf(spiffeId(peer))).catch((e: unknown) => e),
    );
    expect([err.code, err.rawMessage]).toEqual([Code.PermissionDenied, 'caller_not_allowed']);
  });

  it('serves agent-runtime', async () => {
    const res = await handlers.buildContext(req, ctxOf(spiffeId('agent-runtime')));
    expect(res).toEqual({ turns: [], memoryItems: [], retrievalEnabled: false });
  });
});
