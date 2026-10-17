import { describe, expect, it } from 'vitest';
import { DEFAULT_CRON_TZ, nextFireAt, parseSchedule } from './schedule.js';

describe('parseSchedule', () => {
  it('defaults to UTC and honours a CRON_TZ prefix', () => {
    expect(parseSchedule('0 9 * * *')).toEqual({ expression: '0 9 * * *', tz: DEFAULT_CRON_TZ });
    expect(parseSchedule('CRON_TZ=Europe/Berlin 0 9 * * *')).toEqual({
      expression: '0 9 * * *',
      tz: 'Europe/Berlin',
    });
  });

  it('rejects empty expressions and unknown zones', () => {
    expect(() => parseSchedule('')).toThrow();
    expect(() => parseSchedule('CRON_TZ=Nope/Zone 0 9 * * *')).toThrow();
  });
});

describe('nextFireAt', () => {
  it('computes the next UTC fire time', () => {
    expect(nextFireAt('0 9 * * *', new Date('2025-01-01T10:00:00Z')).toISOString()).toBe(
      '2025-01-02T09:00:00.000Z',
    );
  });

  it('follows the zone across a DST change', () => {
    const schedule = 'CRON_TZ=Europe/Berlin 0 9 * * *';
    expect(nextFireAt(schedule, new Date('2025-03-29T12:00:00Z')).toISOString()).toBe(
      '2025-03-30T07:00:00.000Z',
    );
    expect(nextFireAt(schedule, new Date('2025-03-28T12:00:00Z')).toISOString()).toBe(
      '2025-03-29T08:00:00.000Z',
    );
  });
});
