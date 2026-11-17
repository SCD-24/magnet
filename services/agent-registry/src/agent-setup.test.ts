import { afterAll, describe, expect, it } from 'vitest';
import { Code } from '@connectrpc/connect';
import { AGENT_TOOLS_MAX_ACTIONS } from '@magnet/api-contract';
import { spiffeId } from '@magnet/service-kit';
import pg from 'pg';
import { ALLOWED_CALLERS, createAdminHandlers } from './admin.js';
import { setAgentSetupTx } from './agent-setup.js';
import { codeOf, ctxFor, later, unique } from './test-support.js';

const MAX_TOOLS = 20;
// Input is refused before the client is used, so no database is needed.
const noClient = {} as pg.PoolClient;
const valid = {
  userId: unique(),
  agentId: unique(),
  tools: [{ toolId: 't1', version: 1, actions: ['read'] }],
  setup: { key: 'research', subAgents: false, added: [] },
  expectedVersion: 1,
};
const call = (patch: object): Promise<unknown> =>
  later(() => setAgentSetupTx(noClient, { ...valid, ...patch }));

describe('setAgentSetupTx input', () => {
  it('refuses bad ids', async () => {
    expect(await codeOf(call({ userId: 'nope' }))).toBe(Code.InvalidArgument);
    expect(await codeOf(call({ agentId: 'nope' }))).toBe(Code.InvalidArgument);
  });

  it('refuses more than 20 tools and more than 32 actions', async () => {
    const many = Array.from({ length: MAX_TOOLS + 1 }, (_, i) => ({
      toolId: `x${i}`,
      version: 1,
      actions: ['a'],
    }));
    const actions = Array.from({ length: AGENT_TOOLS_MAX_ACTIONS + 1 }, (_, i) => `a${i}`);
    expect(await codeOf(call({ tools: many }))).toBe(Code.InvalidArgument);
    expect(await codeOf(call({ tools: [{ toolId: 't1', version: 1, actions }] }))).toBe(
      Code.InvalidArgument,
    );
  });

  it('refuses expected_version 0', async () => {
    expect(await codeOf(call({ expectedVersion: 0 }))).toBe(Code.InvalidArgument);
  });
});

describe('SetAgentSetup caller check', () => {
  const pool = new pg.Pool();
  afterAll(() => pool.end());

  it('is platform-api only', async () => {
    expect(ALLOWED_CALLERS.setAgentSetup).toEqual([spiffeId('platform-api')]);
    const handlers = createAdminHandlers(pool);
    const res = later(() => handlers.setAgentSetup({} as never, ctxFor('agent-runtime')));
    expect(await codeOf(res)).toBe(Code.PermissionDenied);
  });
});
