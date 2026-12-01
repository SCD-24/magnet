import { describe, expect, it } from 'vitest';
import { Code } from '@connectrpc/connect';
import { AGENT_TOOL_ACTIONS_MAX, AGENT_TOOLS_MAX_ACTIONS } from '@magnet/api-contract';
import type pg from 'pg';
import { setAgentToolsTx } from './agent-tools.js';
import { unique } from './test-support.js';

const ids = { userId: unique(), agentId: unique() };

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
  const agent = { id: ids.agentId, owner_id: ids.userId, active_definition_version: 1 };
  const definition = { agent_id: ids.agentId, version: 1, spec, risky: false, created_at: null };
  const query = (sql: string): Promise<unknown> => {
    if (sql.startsWith('SELECT id, owner_id')) return Promise.resolve({ rows: [agent] });
    if (sql.startsWith('SELECT agent_id, version')) return Promise.resolve({ rows: [definition] });
    return Promise.reject(new Error(`unexpected query: ${sql}`));
  };
  return { query } as unknown as pg.PoolClient;
}

describe('setAgentToolsTx action total', () => {
  const apply = (active: number, requested: number) =>
    setAgentToolsTx(readOnlyClient(active), {
      ...ids,
      tools: grantsOf(requested),
      expectedVersion: 1,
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
