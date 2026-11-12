import { Code, ConnectError, createContextValues } from '@connectrpc/connect';
import type { HandlerContext } from '@connectrpc/connect';
import { GroupKind } from '@magnet/guard-proto';
import { createLogger, peerSpiffeId, spiffeId } from '@magnet/service-kit';
import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import { createAdminHandlers } from './admin.js';
import { createBrainAdminHandlers } from './brain-admin.js';

const BAD_USER = 'not-a-ulid';
const MEMORY = '01HXXXXXXXXXXXXXXXXXXXXXXX';

/** A pool that fails the test if validation lets a request through to the database. */
const pool = {
  connect: () => {
    throw new Error('database must not be reached');
  },
} as unknown as pg.Pool;
const brain = createBrainAdminHandlers(pool, createLogger('brain-admin-test', 'silent'));
const memory = createAdminHandlers(pool);
const platform = {
  values: createContextValues().set(peerSpiffeId, spiffeId('platform-api')),
} as HandlerContext;

async function errorOf(p: Promise<unknown>): Promise<[Code, string] | undefined> {
  return p.then(
    () => undefined,
    (e: unknown) => [ConnectError.from(e).code, ConnectError.from(e).rawMessage],
  );
}

describe('user_id check shared by the admin services', () => {
  const calls = {
    listLessons: () =>
      brain.listLessons(
        { userId: BAD_USER, groupBy: GroupKind.TOOL, includeArchived: false },
        platform,
      ),
    stats: () => brain.stats({ userId: BAD_USER }, platform),
    listThresholds: () => brain.listThresholds({ userId: BAD_USER }, platform),
    deleteMemory: () =>
      memory.deleteMemory({ userId: BAD_USER, memoryId: MEMORY, agentId: '' }, platform),
  };

  it.each(Object.entries(calls))('%s refuses a non-ULID user_id', async (_name, call) => {
    expect(await errorOf(call())).toEqual([Code.InvalidArgument, 'user_id must be a ULID']);
  });
});
