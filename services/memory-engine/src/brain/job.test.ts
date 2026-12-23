import { describe, expect, it } from 'vitest';
import { payloadSchema } from './job.js';

const BEYOND_SAFE_INTEGER = 2 ** 53 + 2;
const HUGE = 1e20;
const FRACTION = 1.5;

const payload = (extra: Record<string, unknown>) => ({
  taskId: 't1',
  agentId: 'a1',
  callShape: { tool: 'shell', names: [] },
  status: 'ok',
  errorClass: 'none',
  taint: [],
  ...extra,
});

describe('payloadSchema durationMs and resultBytes', () => {
  it.each(['durationMs', 'resultBytes'])('%s keeps accepting integers above 2^53', (field) => {
    for (const value of [BEYOND_SAFE_INTEGER, HUGE, 0]) {
      expect(payloadSchema.safeParse(payload({ [field]: value })).success).toBe(true);
    }
  });

  it.each(['durationMs', 'resultBytes'])('%s still rejects fractions and negatives', (field) => {
    for (const value of [FRACTION, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(payloadSchema.safeParse(payload({ [field]: value })).success).toBe(false);
    }
  });
});

describe('payloadSchema program', () => {
  const parsed = (program: unknown) =>
    payloadSchema.parse({ ...payload({}), callShape: { tool: 'shell', program, names: [] } });

  it('reads an empty program as absent so no lesson is stored with program ""', () => {
    expect(parsed('').callShape.program).toBeUndefined();
  });

  it('keeps a real program and an absent one', () => {
    expect(parsed('git').callShape.program).toBe('git');
    expect(parsed(undefined).callShape.program).toBeUndefined();
  });
});
