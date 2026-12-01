import { afterAll, describe, expect, it } from 'vitest';
import { Code } from '@connectrpc/connect';
import { AGENT_TOOL_ACTIONS_MAX, AGENT_TOOLS_MAX_ACTIONS } from '@magnet/api-contract';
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

/** Wire grants holding `total` actions, at most the per-tool maximum each. */
const grantsOf = (total: number) =>
  Array.from({ length: Math.ceil(total / AGENT_TOOLS_MAX_ACTIONS) }, (_, t) => ({
    toolId: `t${t}`,
    version: 1,
    actions: Array.from(
      { length: Math.min(AGENT_TOOLS_MAX_ACTIONS, total - t * AGENT_TOOLS_MAX_ACTIONS) },
      (_, i) => `a${i}`,
    ),
  }));

/** A client that serves only the agent and its active definition holding `total` actions. */
function readOnlyClient(total: number): pg.PoolClient {
  const tools = grantsOf(total).map(({ toolId, ...g }) => ({ tool_id: toolId, ...g }));
  const spec = { name: 'a', instructions: 'x', tools };
  const agent = { id: valid.agentId, owner_id: valid.userId, active_definition_version: 1 };
  const definition = { agent_id: valid.agentId, version: 1, spec, risky: false, created_at: null };
  const query = (sql: string): Promise<unknown> => {
    if (sql.startsWith('SELECT id, owner_id')) return Promise.resolve({ rows: [agent] });
    if (sql.startsWith('SELECT agent_id, version')) return Promise.resolve({ rows: [definition] });
    return Promise.reject(new Error(`unexpected query: ${sql}`));
  };
  return { query } as unknown as pg.PoolClient;
}

describe('setAgentSetupTx action total', () => {
  const apply = (active: number, requested: number) =>
    setAgentSetupTx(readOnlyClient(active), {
      ...valid,
      setup: undefined,
      tools: grantsOf(requested),
    });

  it('accepts exactly the most actions an agent can hold', async () => {
    const max = AGENT_TOOL_ACTIONS_MAX;
    await expect(apply(max, max)).resolves.toMatchObject({ changed: false });
  });

  it('refuses one action more and writes nothing', async () => {
    const total = AGENT_TOOL_ACTIONS_MAX + 1;
    await expect(apply(1, total)).rejects.toMatchObject({
      code: Code.InvalidArgument,
      rawMessage: `an agent can hold at most ${AGENT_TOOL_ACTIONS_MAX} tool actions; this change would give it ${total}`,
    });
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
