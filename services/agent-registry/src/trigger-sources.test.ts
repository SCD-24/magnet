import { describe, expect, it } from 'vitest';
import { create } from '@bufbuild/protobuf';
import { ListTriggerSourcesRequestSchema } from '@magnet/guard-proto';
import { Code, ConnectError } from '@connectrpc/connect';
import { spiffeId } from '@magnet/service-kit';
import pg from 'pg';
import { createAdminHandlers } from './admin.js';
import { ctxFor } from './test-support.js';

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });

describe('ListTriggerSources caller check', () => {
  it('denies callers other than task-scheduler', async () => {
    const handlers = createAdminHandlers(pool);
    const ctx = ctxFor('platform-api');
    const err = await Promise.resolve()
      .then(() => handlers.listTriggerSources(create(ListTriggerSourcesRequestSchema), ctx))
      .catch((e: unknown) => e);
    expect(ConnectError.from(err).code).toBe(Code.PermissionDenied);
    expect(spiffeId('task-scheduler')).toContain('task-scheduler');
  });
});
