import { formatCost } from './formatCost';

describe('formatCost', () => {
  it('uses two decimals from a cent up', () => {
    expect(formatCost(1_500_000, true)).toBe('$1.50');
    expect(formatCost(10_000, true)).toBe('$0.01');
    expect(formatCost(0, true)).toBe('$0.00');
  });

  it('uses four decimals below a cent', () => {
    expect(formatCost(4_200, true)).toBe('$0.0042');
    expect(formatCost(1, true)).toBe('$0.0000');
    expect(formatCost(9_999, true)).toBe('$0.0100');
  });

  it('prefixes at least when the cost is a floor', () => {
    expect(formatCost(2_000_000, false)).toBe('at least $2.00');
    expect(formatCost(4_200, false)).toBe('at least $0.0042');
  });

  it('shows Cost unknown when a floor is zero', () => {
    expect(formatCost(0, false)).toBe('Cost unknown');
  });
});
