import { describe, expect, it } from 'vitest';
import { Code } from '@connectrpc/connect';
import { spiffeId } from '@magnet/service-kit';
import pg from 'pg';
import { ALLOWED_CALLERS, createAdminHandlers } from './admin.js';
import { codeOf, ctxFor } from './test-support.js';

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });

describe('SetAgentTools caller check', () => {
  it('is platform-api only', async () => {
    expect(ALLOWED_CALLERS.setAgentTools).toEqual([spiffeId('platform-api')]);
    const handlers = createAdminHandlers(pool);
    const ctx = ctxFor('agent-runtime');
    const call = Promise.resolve().then(() => handlers.setAgentTools({} as never, ctx));
    expect(await codeOf(call)).toBe(Code.PermissionDenied);
  });
});
