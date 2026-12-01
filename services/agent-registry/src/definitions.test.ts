import { describe, expect, it } from 'vitest';
import { AGENT_TOOL_ACTIONS_MAX } from '@magnet/api-contract';
import { createDefinitionVersionTx } from './definitions.js';
import { WRITE_REACHED, overLimit, readOnlyClient, specOfTotal, unique } from './test-support.js';

describe('createDefinitionVersionTx action total', () => {
  const ids = { userId: unique(), agentId: unique() };
  const create = (active: number, requested: number): Promise<unknown> =>
    createDefinitionVersionTx(readOnlyClient(ids, active), {
      ...ids,
      specJson: new TextEncoder().encode(JSON.stringify(specOfTotal(requested))),
    });
  const max = AGENT_TOOL_ACTIONS_MAX;

  it('refuses a version that raises the total over the limit', async () => {
    await expect(create(max, max + 1)).rejects.toMatchObject(overLimit(max + 1));
    await expect(create(max + 5, max + 6)).rejects.toMatchObject(overLimit(max + 6));
  });

  it('allows a version that lowers an over-limit active total', async () => {
    await expect(create(max + 5, max + 2)).rejects.toThrow(WRITE_REACHED);
  });
});
