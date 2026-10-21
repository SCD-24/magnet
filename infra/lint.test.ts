import { describe, expect, it, vi } from 'vitest';
import { LINT_STEPS, main, selectSteps } from '../scripts/lint.mjs';

describe('lint step selection', () => {
  it('selects every step when --only is absent', () => {
    expect(selectSteps(undefined)).toBe(LINT_STEPS);
  });

  it('keeps run order and filters to the named steps', () => {
    expect(selectSteps(['eslint', 'prettier']).map((s) => s.name)).toEqual(['prettier', 'eslint']);
  });

  it('throws on an unknown step name', () => {
    expect(() => selectSteps(['nope'])).toThrow(/unknown lint step.*nope/);
  });

  it('throws on an empty --only list', () => {
    expect(() => selectSteps([])).toThrow(/at least one step/);
  });

  it('main exits 2 on an unknown step name', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(main(['--only=nope'])).toBe(2);
    spy.mockRestore();
  });
});
