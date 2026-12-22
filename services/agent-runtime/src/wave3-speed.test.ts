import { Outcome } from '@magnet/guard-proto';
import type { ActionOutcome } from '@magnet/guard-proto';
import { describe, expect, it, vi } from 'vitest';
import { delegationOffer } from './delegation-context.js';
import { prepareSubAgent } from './sub-agent.js';

const USER = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const TASK = '01ARZ3NDEKTSV4RRFFQ69G5FAW';
const AGENT = '01ARZ3NDEKTSV4RRFFQ69G5FAX';
const TARGET = '01ARZ3NDEKTSV4RRFFQ69G5FAY';
const REQUEST = '01ARZ3NDEKTSV4RRFFQ69G5FB4';

describe('wave 3 runtime speed optimizations', () => {
  it('reuses roster page handles in delegationOffer without calling getAgent', async () => {
    const getAgent = vi.fn().mockResolvedValue({ handle: 'fallback' });
    const out = await delegationOffer({ getAgent }, [TARGET], {
      userId: USER,
      found: { tools: [] },
      page: [{ id: TARGET, handle: 'dev' }],
    });
    expect(out.handles).toEqual(['dev']);
    expect(getAgent).not.toHaveBeenCalled();
  });

  it('memoizes parent getAgent across checks, version lookup, and model choice in prepareSubAgent', async () => {
    const getAgent = vi.fn().mockResolvedValue({
      tools: [],
      definitionVersion: '4',
      modelClass: 'coordinator',
      modelProvider: 'anthropic',
      modelId: 'claude-sonnet-4-5',
    });
    const client = {
      query: vi.fn((sql: string) => {
        if (sql.includes('t.delegation_depth')) {
          return Promise.resolve({
            rows: [{ hop: 0, correlation_id: null, delegation_depth: 0, thread_id: TASK }],
          });
        }
        if (sql.includes('count(*)')) return Promise.resolve({ rows: [{ n: 0 }] });
        if (sql.includes('INSERT INTO runtime.task')) {
          return Promise.resolve({ rows: [{ id: '01ARZ3NDEKTSV4RRFFQ69G5FC1' }] });
        }
        return Promise.resolve({ rows: [] });
      }),
      release: vi.fn(),
    };
    const pool = { connect: () => Promise.resolve(client) } as never;
    const guard = {
      proposeAction: vi.fn().mockResolvedValue({
        outcome: Outcome.ALLOW,
        approvalId: '',
        reason: '',
        result: new Uint8Array(),
      } as ActionOutcome),
    };
    const prepare = prepareSubAgent({
      pool,
      agents: { getAgent },
      guard,
      newId: () => '01ARZ3NDEKTSV4RRFFQ69G5FC2',
    });
    const res = await prepare({
      userId: USER,
      taskId: TASK,
      parentAgentId: AGENT,
      definitionVersion: '4',
      requestId: REQUEST,
      input: { name: 'helper', brief: 'check tests', tools: [], skills: [] },
    });
    expect(res.status).toBe('started');
    expect(getAgent).toHaveBeenCalledTimes(2);
  });
});
