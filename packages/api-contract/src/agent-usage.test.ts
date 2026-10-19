import { describe, expect, it } from 'vitest';
import { AgentUsage, AgentUsageQuery } from './index.js';

const row = {
  calls: 3,
  input_tokens: 300,
  output_tokens: 30,
  cache_read_tokens: 0,
  cache_write_tokens: 0,
  cost_usd_micros: 1200,
  cost_complete: true,
};
const body = {
  agent_id: '01HZX0000000000000000000AA',
  from: '2025-01-01T00:00:00.000Z',
  to: '2025-01-31T00:00:00.000Z',
  totals: row,
  by_model: [{ provider: 'p-1', model: 'm-1', ...row }],
};

describe('AgentUsageQuery', () => {
  it('accepts no params, either bound, or both', () => {
    expect(AgentUsageQuery.safeParse({}).success).toBe(true);
    expect(AgentUsageQuery.safeParse({ from: body.from }).success).toBe(true);
    expect(AgentUsageQuery.safeParse({ from: body.from, to: body.to }).success).toBe(true);
  });

  it('rejects non-timestamps and unknown keys', () => {
    expect(AgentUsageQuery.safeParse({ from: 'yesterday' }).success).toBe(false);
    expect(AgentUsageQuery.safeParse({ extra: 1 }).success).toBe(false);
  });
});

describe('AgentUsage', () => {
  it('parses a response and an empty one', () => {
    expect(AgentUsage.safeParse(body).success).toBe(true);
    const empty = { ...row, calls: 0, input_tokens: 0, output_tokens: 0, cost_usd_micros: 0 };
    expect(AgentUsage.safeParse({ ...body, totals: empty, by_model: [] }).success).toBe(true);
  });

  it('requires a provider on every by_model row and accepts one model under two providers', () => {
    const noProvider = { model: 'm-1', ...row };
    expect(AgentUsage.safeParse({ ...body, by_model: [noProvider] }).success).toBe(false);
    const twice = [
      { provider: 'p-1', model: 'm-1', ...row },
      { provider: 'p-2', model: 'm-1', ...row },
    ];
    expect(AgentUsage.safeParse({ ...body, by_model: twice }).success).toBe(true);
  });

  it('rejects negative or fractional figures and a missing flag', () => {
    expect(AgentUsage.safeParse({ ...body, totals: { ...row, calls: -1 } }).success).toBe(false);
    expect(AgentUsage.safeParse({ ...body, totals: { ...row, input_tokens: 1.5 } }).success).toBe(
      false,
    );
    const partial: Record<string, unknown> = { ...row };
    delete partial.cost_complete;
    expect(AgentUsage.safeParse({ ...body, totals: partial }).success).toBe(false);
  });
});
