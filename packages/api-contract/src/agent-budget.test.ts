import { describe, expect, it } from 'vitest';
import { AgentBudget, PutAgentBudget, isIanaTimeZone } from './agent-budget.js';

const put = {
  daily_usd_micros: 1_000_000,
  monthly_usd_micros: null,
  timezone: 'Europe/Berlin',
  expected_version: 0,
};
const budget = {
  daily_usd_micros: 1_000_000,
  monthly_usd_micros: 30_000_000,
  timezone: 'UTC',
  version: 2,
  spent_today_usd_micros: 1200,
  spent_month_usd_micros: 5000,
  estimated_today_usd_micros: 0,
  estimated_month_usd_micros: 300,
  cost_complete: true,
};

describe('PutAgentBudget', () => {
  it('accepts positive limits or null and an IANA zone', () => {
    expect(PutAgentBudget.safeParse(put).success).toBe(true);
    const clear = { ...put, daily_usd_micros: null, timezone: 'UTC', expected_version: 3 };
    expect(PutAgentBudget.safeParse(clear).success).toBe(true);
  });

  it('rejects zero, negative, fractional and unsafe limits', () => {
    for (const bad of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, '5']) {
      expect(PutAgentBudget.safeParse({ ...put, daily_usd_micros: bad }).success).toBe(false);
      expect(PutAgentBudget.safeParse({ ...put, monthly_usd_micros: bad }).success).toBe(false);
    }
  });

  it('rejects unknown zones, offsets and empty names', () => {
    for (const zone of ['Mars/Base', '', '+01:00', 'UTC+1', 'Europe/ Berlin', 'x'.repeat(65)]) {
      expect(PutAgentBudget.safeParse({ ...put, timezone: zone }).success).toBe(false);
    }
  });

  it('requires every field, a bounded version and no extra keys', () => {
    expect(PutAgentBudget.safeParse({ ...put, timezone: undefined }).success).toBe(false);
    expect(PutAgentBudget.safeParse({ ...put, expected_version: -1 }).success).toBe(false);
    expect(PutAgentBudget.safeParse({ ...put, expected_version: 2 ** 31 }).success).toBe(false);
    expect(PutAgentBudget.safeParse({ ...put, extra: 1 }).success).toBe(false);
  });
});

describe('AgentBudget', () => {
  it('parses a saved budget and a never-saved default', () => {
    expect(AgentBudget.safeParse(budget).success).toBe(true);
    const fresh = {
      ...budget,
      daily_usd_micros: null,
      monthly_usd_micros: null,
      version: 0,
      spent_today_usd_micros: 0,
      spent_month_usd_micros: 0,
      estimated_today_usd_micros: 0,
      estimated_month_usd_micros: 0,
    };
    expect(AgentBudget.safeParse(fresh).success).toBe(true);
  });

  it('rejects negative spend and a missing cost_complete', () => {
    expect(AgentBudget.safeParse({ ...budget, spent_today_usd_micros: -1 }).success).toBe(false);
    expect(AgentBudget.safeParse({ ...budget, cost_complete: undefined }).success).toBe(false);
    expect(AgentBudget.safeParse({ ...budget, estimated_month_usd_micros: -1 }).success).toBe(
      false,
    );
  });
});

describe('isIanaTimeZone', () => {
  it('knows real zones only', () => {
    expect(isIanaTimeZone('America/New_York')).toBe(true);
    expect(isIanaTimeZone('UTC')).toBe(true);
    expect(isIanaTimeZone('Nowhere/City')).toBe(false);
  });
});
