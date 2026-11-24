import { describe, expect, it } from 'vitest';
import {
  AgentBudget,
  AgentBudgetDefault,
  PutAgentBudget,
  PutAgentBudgetDefault,
  defaultBudgetLimit,
  isIanaTimeZone,
} from './agent-budget.js';

const put = {
  daily_usd_micros: 1_000_000,
  monthly_usd_micros: null,
  timezone: 'Europe/Berlin',
  expected_version: 0,
};
const budget = {
  daily_usd_micros: 1_000_000,
  monthly_usd_micros: 30_000_000,
  source: 'agent',
  effective: { daily_usd_micros: 1_000_000, monthly_usd_micros: 30_000_000 },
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
      source: 'none',
      effective: { daily_usd_micros: null, monthly_usd_micros: null },
      version: 0,
      spent_today_usd_micros: 0,
      spent_month_usd_micros: 0,
      estimated_today_usd_micros: 0,
      estimated_month_usd_micros: 0,
    };
    expect(AgentBudget.safeParse(fresh).success).toBe(true);
    // A never-saved budget under a default: own limits null, the default's limits in `effective`.
    const underDefault = {
      ...fresh,
      source: 'deployment_default',
      effective: { daily_usd_micros: 10_000_000, monthly_usd_micros: 100_000_000 },
    };
    const parsed = AgentBudget.parse(underDefault);
    expect(parsed.daily_usd_micros).toBeNull();
    expect(parsed.effective.daily_usd_micros).toBe(10_000_000);
  });

  it('rejects negative spend and a missing cost_complete', () => {
    expect(AgentBudget.safeParse({ ...budget, spent_today_usd_micros: -1 }).success).toBe(false);
    expect(AgentBudget.safeParse({ ...budget, cost_complete: undefined }).success).toBe(false);
    expect(AgentBudget.safeParse({ ...budget, estimated_month_usd_micros: -1 }).success).toBe(
      false,
    );
  });
});

describe('AgentBudget source and effective', () => {
  it('accepts every source and null effective limits', () => {
    for (const source of ['agent', 'user_default', 'deployment_default', 'none']) {
      expect(AgentBudget.safeParse({ ...budget, source }).success).toBe(true);
    }
    const open = { daily_usd_micros: null, monthly_usd_micros: null };
    expect(AgentBudget.safeParse({ ...budget, effective: open }).success).toBe(true);
  });

  it('rejects an unknown source, a missing effective and a zero effective limit', () => {
    expect(AgentBudget.safeParse({ ...budget, source: 'other' }).success).toBe(false);
    expect(AgentBudget.safeParse({ ...budget, effective: undefined }).success).toBe(false);
    const zero = { daily_usd_micros: 0, monthly_usd_micros: null };
    expect(AgentBudget.safeParse({ ...budget, effective: zero }).success).toBe(false);
  });
});

const budgetDefault = {
  daily_usd_micros: 2_000_000,
  monthly_usd_micros: null,
  version: 0,
  saved: false,
  deployment: { daily_usd_micros: 10_000_000, monthly_usd_micros: null },
};

describe('AgentBudgetDefault', () => {
  it('parses a never-saved and a saved default', () => {
    expect(AgentBudgetDefault.safeParse(budgetDefault).success).toBe(true);
    const saved = { ...budgetDefault, version: 4, saved: true };
    expect(AgentBudgetDefault.safeParse(saved).success).toBe(true);
  });

  it('rejects a missing deployment, a bad limit and a negative version', () => {
    expect(AgentBudgetDefault.safeParse({ ...budgetDefault, deployment: undefined }).success).toBe(
      false,
    );
    expect(AgentBudgetDefault.safeParse({ ...budgetDefault, daily_usd_micros: 0 }).success).toBe(
      false,
    );
    expect(AgentBudgetDefault.safeParse({ ...budgetDefault, version: -1 }).success).toBe(false);
    expect(AgentBudgetDefault.safeParse({ ...budgetDefault, saved: undefined }).success).toBe(
      false,
    );
  });
});

describe('PutAgentBudgetDefault', () => {
  const body = { daily_usd_micros: 1_000_000, monthly_usd_micros: null, expected_version: 0 };

  it('accepts positive limits or null', () => {
    expect(PutAgentBudgetDefault.safeParse(body).success).toBe(true);
    expect(
      PutAgentBudgetDefault.safeParse({ ...body, daily_usd_micros: null, expected_version: 3 })
        .success,
    ).toBe(true);
  });

  it('rejects bad limits, a bad version, a timezone and extra keys', () => {
    for (const bad of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, '5']) {
      expect(PutAgentBudgetDefault.safeParse({ ...body, daily_usd_micros: bad }).success).toBe(
        false,
      );
    }
    expect(PutAgentBudgetDefault.safeParse({ ...body, expected_version: -1 }).success).toBe(false);
    expect(PutAgentBudgetDefault.safeParse({ ...body, expected_version: 2 ** 31 }).success).toBe(
      false,
    );
    expect(PutAgentBudgetDefault.safeParse({ ...body, timezone: 'UTC' }).success).toBe(false);
    expect(PutAgentBudgetDefault.safeParse({ ...body, expected_version: undefined }).success).toBe(
      false,
    );
  });
});

describe('defaultBudgetLimit', () => {
  const parse = (v: unknown) => defaultBudgetLimit(10).safeParse(v);

  it('uses the fallback for unset, empty and blank values', () => {
    for (const v of [undefined, '', '   ']) expect(parse(v)).toMatchObject({ data: 10 });
  });

  it('keeps 0 as the opt-out and accepts positive integers, numeric strings included', () => {
    expect(parse('0')).toMatchObject({ data: 0 });
    expect(parse(0)).toMatchObject({ data: 0 });
    expect(parse('5000000')).toMatchObject({ data: 5_000_000 });
  });

  it('rejects negative, fractional, non-numeric and unsafe values', () => {
    for (const v of ['-1', '1.5', 'abc', String(Number.MAX_SAFE_INTEGER + 1)]) {
      expect(parse(v).success).toBe(false);
    }
  });
});

describe('isIanaTimeZone', () => {
  it('knows real zones only', () => {
    expect(isIanaTimeZone('America/New_York')).toBe(true);
    expect(isIanaTimeZone('UTC')).toBe(true);
    expect(isIanaTimeZone('Nowhere/City')).toBe(false);
  });
});
