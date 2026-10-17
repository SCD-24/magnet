import { formatNextFire, scheduleText, timezoneLabel } from './scheduleText';

describe('scheduleText', () => {
  it.each([
    ['* * * * *', 'Every minute'],
    ['*/1 * * * *', 'Every minute'],
    ['*/5 * * * *', 'Every 5 minutes'],
    ['*/15 * * * *', 'Every 15 minutes'],
    ['0 * * * *', 'Every hour'],
    ['30 * * * *', 'Every hour at :30'],
    ['5 * * * *', 'Every hour at :05'],
    ['0 */2 * * *', 'Every 2 hours'],
    ['0 */1 * * *', 'Every hour'],
    ['0 9 * * *', 'Every day at 09:00'],
    ['5 7 * * *', 'Every day at 07:05'],
    ['45 23 * * *', 'Every day at 23:45'],
    ['30 8 * * 1-5', 'Weekdays at 08:30'],
    ['30 8 * * 1,2,3,4,5', 'Weekdays at 08:30'],
    ['0 10 * * 0,6', 'Weekends at 10:00'],
    ['0 10 * * 6,0', 'Weekends at 10:00'],
    ['0 10 * * 6,7', 'Weekends at 10:00'],
    ['0 9 * * 1', 'Every Monday at 09:00'],
    ['0 9 * * 0', 'Every Sunday at 09:00'],
    ['0 9 * * 7', 'Every Sunday at 09:00'],
    ['0 9 * * 1,3,5', 'Mon, Wed and Fri at 09:00'],
    ['0 9 * * 2,4', 'Tue and Thu at 09:00'],
    ['0 9 * * 0-6', 'Every day at 09:00'],
    ['0 9 1 * *', 'Monthly on the 1st at 09:00'],
    ['0 9 2 * *', 'Monthly on the 2nd at 09:00'],
    ['0 9 3 * *', 'Monthly on the 3rd at 09:00'],
    ['0 9 4 * *', 'Monthly on the 4th at 09:00'],
    ['0 9 11 * *', 'Monthly on the 11th at 09:00'],
    ['0 9 12 * *', 'Monthly on the 12th at 09:00'],
    ['0 9 13 * *', 'Monthly on the 13th at 09:00'],
    ['0 9 21 * *', 'Monthly on the 21st at 09:00'],
    ['0 9 22 * *', 'Monthly on the 22nd at 09:00'],
    ['0 9 23 * *', 'Monthly on the 23rd at 09:00'],
    ['0 9 31 * *', 'Monthly on the 31st at 09:00'],
    ['  0   9 * * *  ', 'Every day at 09:00'],
  ])('describes %j as %j', (cron, text) => {
    expect(scheduleText(cron)).toBe(text);
  });

  it.each([
    '0 9 * 6 *',
    '0 9 1 * 1',
    '*/5 9 * * *',
    '*/0 * * * *',
    '*/60 * * * *',
    '0 */24 * * *',
    '5 */2 * * *',
    '60 9 * * *',
    '0 24 * * *',
    '0 9 0 * *',
    '0 9 32 * *',
    '0 9 * * 8',
    '0 9 * * 5-1',
    '0 9 * * MON',
    '0 9 1,15 * *',
    '0 9 * *',
    '0 9 * * * *',
    '',
    'not a cron',
    '@daily',
  ])('falls back to the raw expression for %j', (cron) => {
    expect(scheduleText(cron)).toBe(cron);
  });
});

describe('formatNextFire', () => {
  const INSTANT = '2025-06-09T07:00:00Z';

  it('formats in the routine timezone', () => {
    expect(formatNextFire(INSTANT, 'Europe/Paris')).toBe('Mon 9 Jun, 09:00');
    expect(formatNextFire(INSTANT, 'Asia/Tokyo')).toBe('Mon 9 Jun, 16:00');
    expect(formatNextFire(INSTANT, 'America/Los_Angeles')).toBe('Mon 9 Jun, 00:00');
  });

  it('rolls the date over with the timezone', () => {
    expect(formatNextFire('2025-06-09T23:30:00Z', 'Asia/Tokyo')).toBe('Tue 10 Jun, 08:30');
  });

  it('falls back to UTC for an invalid timezone', () => {
    expect(formatNextFire(INSTANT, 'Nowhere/Land')).toBe('Mon 9 Jun, 07:00');
  });

  it('returns the input when it is not a date', () => {
    expect(formatNextFire('soon', 'UTC')).toBe('soon');
  });
});

describe('timezoneLabel', () => {
  it('keeps a valid IANA name and falls back to UTC', () => {
    expect(timezoneLabel('Europe/Paris')).toBe('Europe/Paris');
    expect(timezoneLabel('Nowhere/Land')).toBe('UTC');
  });
});
