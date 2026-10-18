import { dayBreaks, dayOf } from './dayDivider';

// Local-time constructors keep these independent of the machine's zone.
const NOW = new Date(2026, 2, 4, 15, 0, 0);
const iso = (...args: [number, number, number, number?, number?]): string =>
  new Date(args[0], args[1], args[2], args[3] ?? 12, args[4] ?? 0).toISOString();

describe('dayOf', () => {
  it('labels the current day Today', () => {
    expect(dayOf(iso(2026, 2, 4, 8), NOW, 'en-US')).toEqual({ key: '2026-03-04', label: 'Today' });
  });

  it('labels the previous day Yesterday', () => {
    expect(dayOf(iso(2026, 2, 3, 23, 59), NOW, 'en-US')).toEqual({
      key: '2026-03-03',
      label: 'Yesterday',
    });
  });

  it('uses a short date earlier in the same year, without the year', () => {
    expect(dayOf(iso(2026, 2, 2), NOW, 'en-US')?.label).toBe('Mon, Mar 2');
  });

  it('adds the year when it is not the current year', () => {
    expect(dayOf(iso(2025, 11, 31), NOW, 'en-US')?.label).toBe('Wed, Dec 31, 2025');
  });

  it('returns undefined for a missing or invalid timestamp', () => {
    expect(dayOf(undefined, NOW)).toBeUndefined();
    expect(dayOf('not a date', NOW)).toBeUndefined();
  });

  it('splits days at local midnight', () => {
    const late = dayOf(iso(2026, 2, 3, 23, 59), NOW, 'en-US');
    const early = dayOf(iso(2026, 2, 4, 0, 1), NOW, 'en-US');
    expect(late?.key).toBe('2026-03-03');
    expect(early?.key).toBe('2026-03-04');
  });

  it('counts Yesterday across the start of a month', () => {
    const now = new Date(2026, 2, 1, 9, 0, 0);
    expect(dayOf(iso(2026, 1, 28), now, 'en-US')?.label).toBe('Yesterday');
  });
});

describe('dayBreaks', () => {
  it('marks the first entry of each day only', () => {
    const breaks = dayBreaks(
      [iso(2026, 2, 2, 9), iso(2026, 2, 2, 10), iso(2026, 2, 3, 9), iso(2026, 2, 4, 9)],
      NOW,
      'en-US',
    );
    expect(breaks.map((day) => day?.label)).toEqual([
      'Mon, Mar 2',
      undefined,
      'Yesterday',
      'Today',
    ]);
  });

  it('never starts a day with an untimestamped entry', () => {
    const breaks = dayBreaks([undefined, iso(2026, 2, 4, 9), undefined, 'nope'], NOW, 'en-US');
    expect(breaks.map((day) => day?.label)).toEqual([undefined, 'Today', undefined, undefined]);
  });

  it('does not repeat a day around an untimestamped entry', () => {
    const breaks = dayBreaks([iso(2026, 2, 4, 9), undefined, iso(2026, 2, 4, 11)], NOW, 'en-US');
    expect(breaks.map((day) => day?.label)).toEqual(['Today', undefined, undefined]);
  });
});
