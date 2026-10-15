import { describe, expect, it } from 'vitest';
import { isQuiet, localMinutes, quietDelayMs } from './quiet-hours.js';

const MIN = 60_000;
const NIGHT = { quietStartMin: 1320, quietEndMin: 420, timezone: 'UTC' };
const at = (h: number, m: number): number => Date.UTC(2024, 0, 1, h, m);

describe('isQuiet', () => {
  it('is inclusive at start and end, same-day window', () => {
    expect(isQuiet(60, 60, 120)).toBe(true);
    expect(isQuiet(120, 60, 120)).toBe(true);
    expect(isQuiet(121, 60, 120)).toBe(false);
  });

  it('crosses midnight', () => {
    expect(isQuiet(1320, 1320, 420)).toBe(true);
    expect(isQuiet(0, 1320, 420)).toBe(true);
    expect(isQuiet(420, 1320, 420)).toBe(true);
    expect(isQuiet(421, 1320, 420)).toBe(false);
  });
});

describe('localMinutes', () => {
  it('applies the timezone and falls back to UTC when invalid', () => {
    expect(localMinutes(at(23, 30), 'Asia/Tokyo')).toBe(8 * 60 + 30);
    expect(localMinutes(at(23, 30), 'Nope/Zone')).toBe(23 * 60 + 30);
    expect(localMinutes(at(0, 5), 'UTC')).toBe(5);
  });
});

describe('quietDelayMs', () => {
  it('is 0 without a window or outside it', () => {
    expect(quietDelayMs(at(23, 30), { timezone: 'UTC' })).toBe(0);
    expect(quietDelayMs(at(12, 0), NIGHT)).toBe(0);
  });

  it('defers to the minute after the window end, across midnight', () => {
    expect(quietDelayMs(at(23, 30), NIGHT)).toBe(451 * MIN);
    expect(quietDelayMs(at(2, 0), NIGHT)).toBe(301 * MIN);
  });

  it('is DST-correct across the spring-forward gap', () => {
    const now = Date.UTC(2024, 2, 10, 6, 30); // 01:30 EST
    const window = { quietStartMin: 0, quietEndMin: 179, timezone: 'America/New_York' };
    expect(quietDelayMs(now, window)).toBe(30 * MIN); // 03:00 EDT = 07:00Z
  });

  it('resolves a quiet end inside the spring-forward gap to the gap end', () => {
    const now = Date.UTC(2024, 2, 10, 6, 30);
    const window = { quietStartMin: 0, quietEndMin: 149, timezone: 'America/New_York' };
    expect(quietDelayMs(now, window)).toBe(30 * MIN);
  });

  it('is DST-correct across the fall-back repeat', () => {
    const now = Date.UTC(2024, 10, 3, 4, 30); // 00:30 EDT
    const window = { quietStartMin: 0, quietEndMin: 179, timezone: 'America/New_York' };
    expect(quietDelayMs(now, window)).toBe(210 * MIN); // 03:00 EST = 08:00Z
  });

  it('evaluates in the route timezone', () => {
    expect(quietDelayMs(at(23, 30), { ...NIGHT, timezone: 'Asia/Tokyo' })).toBe(0);
  });
});
