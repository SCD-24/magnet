import { Code, ConnectError, createContextValues } from '@connectrpc/connect';
import type { HandlerContext } from '@connectrpc/connect';
import { peerSpiffeId, spiffeId } from '@magnet/service-kit';
import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import type { RetrievalSettings } from '../config.js';
import { settingsHandlers } from './settings.js';
import type { PutEmbeddingSettingReq } from './settings.js';

const USER = '01HZZZZZZZZZZZZZZZZZZZZZZZ';

/** A pool that records every statement and answers each with no rows. */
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
  embeddingModel: { provider: 'openai', model: 'embed-small' },
  gatewayUrl: 'http://gateway',
});

const ctxOf = (peer: string): HandlerContext =>
  ({ values: createContextValues().set(peerSpiffeId, peer) }) as HandlerContext;

const put: PutEmbeddingSettingReq = {
  userId: USER,
  setting: { embeddings: 'default', provider: '', model: '', version: 0 },
  expectedVersion: 0,
};

const errorOf = (p: Promise<unknown>): Promise<ConnectError> =>
  p.then(
    () => {
      throw new Error('expected a rejection');
    },
    (e: unknown) => ConnectError.from(e),
  );

describe('KnowledgeAdmin retrieval settings handlers', () => {
  it('refuses a caller that is not platform-api', async () => {
    const { pool, statements } = fakePool();
    const handlers = settingsHandlers(pool, settings(true));
    const worker = ctxOf(spiffeId('agent-worker'));
    for (const call of [
      handlers.getRetrieval({ userId: USER }, worker),
      handlers.putEmbeddingSetting(put, worker),
    ]) {
      const err = await errorOf(call);
      expect(err.code).toBe(Code.PermissionDenied);
    }
    expect(statements).toEqual([]);
  });

  it('answers retrieval_off before any query while the flag is off', async () => {
    const { pool, statements } = fakePool();
    const handlers = settingsHandlers(pool, settings(false));
    const api = ctxOf(spiffeId('platform-api'));
    for (const call of [
      handlers.getRetrieval({ userId: USER }, api),
      handlers.putEmbeddingSetting(put, api),
    ]) {
      const err = await errorOf(call);
      expect([err.code, err.rawMessage]).toEqual([Code.FailedPrecondition, 'retrieval_off']);
    }
    expect(statements).toEqual([]);
  });
});
