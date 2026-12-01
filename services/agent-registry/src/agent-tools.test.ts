import { describe, expect, it } from 'vitest';
import { AGENT_TOOL_ACTIONS_MAX } from '@magnet/api-contract';
import { setAgentToolsTx } from './agent-tools.js';
import { WRITE_REACHED, grantsOf, overLimit, readOnlyClient, unique } from './test-support.js';

const ids = { userId: unique(), agentId: unique() };

describe('setAgentToolsTx action total', () => {
  const apply = (active: number, requested: number) =>
    setAgentToolsTx(readOnlyClient(ids, active), {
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
    await expect(apply(1, total)).rejects.toMatchObject(overLimit(total));
  });

  it('lets an agent over the limit save fewer actions but not more', async () => {
    const over = AGENT_TOOL_ACTIONS_MAX + 5;
    await expect(apply(over, over - 3)).rejects.toThrow(WRITE_REACHED);
    await expect(apply(over, over + 1)).rejects.toMatchObject(overLimit(over + 1));
  });
});
