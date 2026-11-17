import { describe, expect, it } from 'vitest';
import { Code } from '@connectrpc/connect';
import { spiffeId } from '@magnet/service-kit';
import pg from 'pg';
import { ALLOWED_CALLERS, createAdminHandlers } from './admin.js';
import { reconcileAdded } from './agent-tools.js';
import { codeOf, ctxFor } from './test-support.js';

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });

describe('reconcileAdded', () => {
  const t1 = { tool_id: 't1', version: 1, actions: ['read', 'send'] };
  const t2 = { tool_id: 't2', version: 1, actions: ['go'] };
  const tools = [t1, t2];
  const setup = {
    key: 'research',
    sub_agents: true,
    added: [
      { tool_id: 't1', actions: ['read', 'send'] },
      { tool_id: 't2', actions: ['go'] },
    ],
  };

  it('keeps the setup as it is for an untouched allowlist', () => {
    expect(reconcileAdded(setup, tools)).toEqual(setup);
  });

  it('forgets an action the allowlist no longer grants', () => {
    const next = [{ tool_id: 't1', version: 1, actions: ['read'] }, t2];
    expect(reconcileAdded(setup, next)).toEqual({
      ...setup,
      added: [
        { tool_id: 't1', actions: ['read'] },
        { tool_id: 't2', actions: ['go'] },
      ],
    });
  });

  it('drops the addition of a removed tool', () => {
    expect(reconcileAdded(setup, [t1])).toEqual({
      ...setup,
      added: [{ tool_id: 't1', actions: ['read', 'send'] }],
    });
  });

  it('leaves a spec without a setup without one', () => {
    expect(reconcileAdded(undefined, tools)).toBeUndefined();
  });
});

describe('SetAgentTools caller check', () => {
  it('is platform-api only', async () => {
    expect(ALLOWED_CALLERS.setAgentTools).toEqual([spiffeId('platform-api')]);
    const handlers = createAdminHandlers(pool);
    const ctx = ctxFor('agent-runtime');
    const call = Promise.resolve().then(() => handlers.setAgentTools({} as never, ctx));
    expect(await codeOf(call)).toBe(Code.PermissionDenied);
  });
});
