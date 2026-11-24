import { formatUsd, parseUsd, usdInput } from './budgetDollars';

describe('dollar conversion', () => {
  it('parses dollars to micro-dollars exactly', () => {
    expect(parseUsd('5')).toEqual({ micros: 5_000_000 });
    expect(parseUsd(' 0.000001 ')).toEqual({ micros: 1 });
    expect(parseUsd('2.50')).toEqual({ micros: 2_500_000 });
    expect(parseUsd('19.99')).toEqual({ micros: 19_990_000 });
  });

  it.each(['', '0', '0.00', '-1', '1e3', '1.1234567', '$5', '9007199254740993'])(
    'rejects %j',
    (text) => expect(parseUsd(text)).toHaveProperty('error'),
  );

  it('formats micro-dollars', () => {
    expect(formatUsd(null)).toBe('No limit');
    expect(formatUsd(5_000_000)).toBe('$5.00');
    expect(formatUsd(1)).toBe('$0.000001');
    expect(usdInput(2_500_000)).toBe('2.5');
    expect(usdInput(100_000_000)).toBe('100');
  });
});
