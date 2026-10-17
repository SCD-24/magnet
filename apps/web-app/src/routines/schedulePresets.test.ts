import {
  DEFAULT_SCHEDULE,
  PRESETS,
  buildCron,
  cronError,
  parseCron,
  scheduleError,
  timezoneOptions,
  type Schedule,
} from './schedulePresets';

const at = (change: Partial<Schedule>): Schedule => ({ ...DEFAULT_SCHEDULE, ...change });

describe('schedulePresets', () => {
  it('lists every preset in order', () => {
    expect(PRESETS.map((p) => p.label)).toEqual([
      'Hourly',
      'Daily',
      'Weekdays',
      'Weekly',
      'Monthly',
      'Custom',
    ]);
  });

  it.each([
    [at({ preset: 'hourly', minute: 15 }), '15 * * * *'],
    [at({ preset: 'daily', time: '09:00' }), '0 9 * * *'],
    [at({ preset: 'weekdays', time: '08:30' }), '30 8 * * 1-5'],
    [at({ preset: 'weekly', time: '17:45', weekday: 5 }), '45 17 * * 5'],
    [at({ preset: 'monthly', time: '06:05', monthDay: 15 }), '5 6 15 * *'],
    [at({ preset: 'custom', custom: ' */10 * * * * ' }), '*/10 * * * *'],
  ])('builds the cron of %j', (schedule, cron) => {
    expect(buildCron(schedule)).toBe(cron);
  });

  it('builds nothing from an unfinished detail', () => {
    expect(buildCron(at({ preset: 'daily', time: '' }))).toBe('');
    expect(buildCron(at({ preset: 'hourly', minute: 75 }))).toBe('');
  });

  it.each([
    ['15 * * * *', 'hourly'],
    ['0 9 * * *', 'daily'],
    ['30 8 * * 1-5', 'weekdays'],
    ['45 17 * * 5', 'weekly'],
    ['0 8 * * 0', 'weekly'],
    ['5 6 15 * *', 'monthly'],
    ['*/10 * * * *', 'custom'],
    ['0 9 * * 7', 'custom'],
    ['0 9 31 * *', 'custom'],
    ['0 9 1 6 *', 'custom'],
    ['0 9 * *', 'custom'],
  ])('reads %s as %s', (cron, preset) => {
    expect(parseCron(cron).preset).toBe(preset);
  });

  it('round-trips every preset', () => {
    for (const cron of ['15 * * * *', '0 9 * * *', '30 8 * * 1-5', '45 17 * * 5', '5 6 15 * *']) {
      expect(buildCron(parseCron(cron))).toBe(cron);
    }
  });

  it('keeps the detail of a parsed preset', () => {
    expect(parseCron('45 17 * * 5')).toMatchObject({ time: '17:45', weekday: 5 });
    expect(parseCron('5 6 15 * *')).toMatchObject({ time: '06:05', monthDay: 15 });
    expect(parseCron('15 * * * *').minute).toBe(15);
    expect(parseCron('*/10 * * * *').custom).toBe('*/10 * * * *');
  });

  it('validates free-form cron with the API contract', () => {
    expect(cronError('*/10 * * * *')).toBeNull();
    expect(cronError('0 9 * * MON')).toBeNull();
    expect(cronError('')).toBe('Enter a cron expression.');
    expect(cronError('   ')).toBe('Enter a cron expression.');
    expect(cronError('nonsense')).toMatch(/not a valid cron expression/i);
    expect(cronError('61 * * * *')).toMatch(/not a valid cron expression/i);
  });

  it('reports the error of the active preset only', () => {
    expect(scheduleError(at({ preset: 'daily', custom: 'nonsense' }))).toBeNull();
    expect(scheduleError(at({ preset: 'custom', custom: 'nonsense' }))).not.toBeNull();
    expect(scheduleError(at({ preset: 'daily', time: '' }))).toBe('Choose a time.');
    expect(scheduleError(at({ preset: 'hourly', minute: 60 }))).toBe(
      'Minute must be between 0 and 59.',
    );
    expect(scheduleError(at({ preset: 'hourly', minute: 0 }))).toBeNull();
  });

  it('always offers UTC and the current timezone', () => {
    const options = timezoneOptions('Mars/Olympus');
    expect(options).toContain('UTC');
    expect(options).toContain('Mars/Olympus');
    expect(new Set(options).size).toBe(options.length);
  });
});
