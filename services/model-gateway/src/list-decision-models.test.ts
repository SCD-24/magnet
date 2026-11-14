import { Code, ConnectError } from '@connectrpc/connect';
import type { ListDecisionModelsRequest } from '@magnet/guard-proto';
import { describe, expect, it, vi } from 'vitest';
import { DecisionError } from './decision/types.js';
import type { DecisionModelOut } from './decision/types.js';
import type { GenerateDeps } from './deps.js';
import { createListDecisionModels } from './list-decision-models.js';

const ID = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const req = (userId: string) => ({ userId }) as ListDecisionModelsRequest;

const adapter = (list: () => Promise<DecisionModelOut[]>) => ({
  decide: vi.fn(),
  listModels: vi.fn(list),
});

function setup() {
  const decision = {
    typesafe: adapter(async () => []),
    openrouter: adapter(async () => [
      { provider: 'openrouter', model: '~typesafe/jev-latest', displayName: 'jev' },
    ]),
    chat: adapter(async () => Promise.reject(new DecisionError('unavailable'))),
  };
  const logger = { info: vi.fn(), warn: vi.fn() };
  const deps = { decision, logger } as unknown as GenerateDeps;
  return { list: createListDecisionModels(deps), decision, logger };
}

describe('ListDecisionModels', () => {
  it('offers only connected sources, tagged with the adapter name', async () => {
    const { list, logger } = setup();
    const res = await list(req(ID));
    expect(res.models).toEqual([
      {
        source: 'openrouter',
        provider: 'openrouter',
        model: '~typesafe/jev-latest',
        displayName: 'jev',
      },
    ]);
    expect(logger.warn).toHaveBeenCalledWith(
      { source: 'chat', kind: 'unavailable' },
      'decision model listing failed',
    );
  });

  it('rejects a bad user id before any adapter call', async () => {
    const { list, decision } = setup();
    const err = ConnectError.from(await list(req('nope')).catch((e: unknown) => e));
    expect(err.code).toBe(Code.InvalidArgument);
    expect(decision.typesafe.listModels).not.toHaveBeenCalled();
  });

  it('lists nothing when no decision adapters are configured', async () => {
    const logger = { info: vi.fn(), warn: vi.fn() };
    const list = createListDecisionModels({ logger } as unknown as GenerateDeps);
    expect((await list(req(ID))).models).toEqual([]);
  });
});
