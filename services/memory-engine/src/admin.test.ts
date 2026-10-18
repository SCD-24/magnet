import { Code, ConnectError, createContextValues } from '@connectrpc/connect';
import type { HandlerContext } from '@connectrpc/connect';
import { peerSpiffeId, spiffeId } from '@magnet/service-kit';
import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import { MAX_CONTENT_CHARS, createAdminHandlers } from './admin.js';

const USER = '01HZZZZZZZZZZZZZZZZZZZZZZZ';
const AGENT = '01HYYYYYYYYYYYYYYYYYYYYYYY';
const MEMORY = '01HXXXXXXXXXXXXXXXXXXXXXXX';

/** A pool that fails the test if validation lets a request through to the database. */
const pool = {
  connect: () => {
    throw new Error('database must not be reached');
  },
} as unknown as pg.Pool;
const handlers = createAdminHandlers(pool);

const ctxOf = (peer: string | undefined): HandlerContext =>
  ({ values: createContextValues().set(peerSpiffeId, peer) }) as HandlerContext;
const platform = ctxOf(spiffeId('platform-api'));

async function codeOf(p: Promise<unknown>): Promise<Code | undefined> {
  return p.then(
    () => undefined,
    (e: unknown) => ConnectError.from(e).code,
  );
}

const create = { userId: USER, agentId: AGENT, kind: 'fact', content: 'likes tea' };
const update = { userId: USER, memoryId: MEMORY, expectedVersion: 1, agentId: '', content: 'x' };

describe('MemoryAdmin caller check', () => {
  const calls = {
    listMemories: () =>
      handlers.listMemories(
        { userId: USER, agentId: AGENT, pageSize: 0, pageToken: '' },
        ctxOf(spiffeId('agent-worker')),
      ),
    createMemory: () => handlers.createMemory(create, ctxOf(spiffeId('agent-worker'))),
    updateMemory: () => handlers.updateMemory(update, ctxOf(spiffeId('agent-worker'))),
    deleteMemory: () =>
      handlers.deleteMemory(
        { userId: USER, memoryId: MEMORY, agentId: '' },
        ctxOf(spiffeId('agent-worker')),
      ),
  };

  it.each(Object.entries(calls))('%s refuses a non-platform-api peer', async (_name, call) => {
    expect(await codeOf(call())).toBe(Code.PermissionDenied);
  });

  it('lets platform-api through to validation', async () => {
    const bad = { ...create, kind: 'nope' };
    expect(await codeOf(handlers.createMemory(bad, platform))).toBe(Code.InvalidArgument);
  });
});

describe('MemoryAdmin validation', () => {
  it.each([
    ['user id', { ...create, userId: 'bad' }],
    ['agent id', { ...create, agentId: 'bad' }],
    ['kind', { ...create, kind: 'secret' }],
    ['empty content', { ...create, content: '' }],
    ['blank content', { ...create, content: '  \n' }],
    ['long content', { ...create, content: 'x'.repeat(MAX_CONTENT_CHARS + 1) }],
    ['NUL content', { ...create, content: 'a\u0000b' }],
  ])('CreateMemory rejects %s', async (_name, req) => {
    expect(await codeOf(handlers.createMemory(req, platform))).toBe(Code.InvalidArgument);
  });

  it.each([
    ['memory id', { ...update, memoryId: 'bad' }],
    ['agent id', { ...update, agentId: 'bad' }],
    ['version 0', { ...update, expectedVersion: 0 }],
    ['kind', { ...update, kind: 'nope' }],
    ['empty content', { ...update, content: '' }],
    ['no change', { ...update, content: undefined }],
  ])('UpdateMemory rejects %s', async (_name, req) => {
    expect(await codeOf(handlers.updateMemory(req, platform))).toBe(Code.InvalidArgument);
  });

  it('ListMemories and DeleteMemory reject bad ids, sizes and tokens', async () => {
    const list = { userId: USER, agentId: AGENT, pageSize: 0, pageToken: '' };
    for (const bad of [
      { ...list, userId: 'x' },
      { ...list, agentId: 'x' },
      { ...list, pageSize: -1 },
      { ...list, pageToken: 'not-a-token' },
    ]) {
      expect(await codeOf(handlers.listMemories(bad, platform))).toBe(Code.InvalidArgument);
    }
    const del = { userId: USER, memoryId: MEMORY, agentId: '' };
    for (const bad of [
      { ...del, userId: 'x' },
      { ...del, memoryId: 'x' },
      { ...del, agentId: 'x' },
    ]) {
      expect(await codeOf(handlers.deleteMemory(bad, platform))).toBe(Code.InvalidArgument);
    }
  });
});
