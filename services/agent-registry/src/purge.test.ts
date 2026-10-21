import { describe, expect, it } from 'vitest';
import { Code } from '@connectrpc/connect';
import { spiffeId } from '@magnet/service-kit';
import pg from 'pg';
import { ALLOWED_CALLERS, createAdminHandlers } from './admin.js';
import { codeOf, ctxFor, unique } from './test-support.js';

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });

describe('PurgeAgent caller check', () => {
  it('is platform-api only', async () => {
    expect(ALLOWED_CALLERS.purgeAgent).toEqual([spiffeId('platform-api')]);
    const handlers = createAdminHandlers(pool);
    for (const peer of ['agent-runtime', 'channel-gateway', 'task-scheduler', 'memory-engine']) {
      const call = Promise.resolve().then(() => handlers.purgeAgent({} as never, ctxFor(peer)));
      expect(await codeOf(call)).toBe(Code.PermissionDenied);
    }
  });

  it('rejects a malformed user id for platform-api', async () => {
    const handlers = createAdminHandlers(pool);
    const call = Promise.resolve().then(() =>
      handlers.purgeAgent(
        { userId: 'bad', agentId: unique(), eventId: unique() } as never,
        ctxFor('platform-api'),
      ),
    );
    expect(await codeOf(call)).toBe(Code.InvalidArgument);
  });
});
