import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MAX_ROUTINE_NAME_LENGTH,
  MAX_ROUTINE_PROMPT_BYTES,
  MAX_ROUTINE_PROMPT_CHARS,
  RoutineStoreError,
  toJson,
  validateFields,
  validateSchedule,
  validateShape,
  type RoutineFields,
  type RoutineRow,
} from './routines-store-core.js';

const fields: RoutineFields = {
  name: 'Daily digest',
  kind: 'schedule',
  cron: '0 9 * * *',
  timezone: 'Europe/Berlin',
  eventFilter: null,
  prompt: 'Summarise the inbox',
  enabled: true,
};

const row: RoutineRow = {
  id: '01J00000000000000000000001',
  agent_id: '01J00000000000000000000002',
  name: 'n',
  kind: 'schedule',
  cron: '0 9 * * *',
  timezone: 'UTC',
  event_filter: null,
  prompt: 'p',
  enabled: true,
  created_at: new Date('2026-01-01T00:00:00Z'),
  updated_at: new Date('2026-01-02T00:00:00Z'),
  version: '1767312000000000',
  delivery: 'chat',
  delivery_room_id: null,
  paused_by: null,
};

function invalidField(fn: () => void): string | undefined {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(RoutineStoreError);
    expect((err as RoutineStoreError).code).toBe('invalid');
    return (err as RoutineStoreError).detail.field;
  }
  throw new Error('expected RoutineStoreError');
}

describe('routine validation', () => {
  it('accepts a valid schedule routine', () => {
    expect(() => validateFields(fields)).not.toThrow();
  });

  it.each([
    ['empty name', { name: '' }, 'name'],
    ['over-long name', { name: 'x'.repeat(MAX_ROUTINE_NAME_LENGTH + 1) }, 'name'],
    ['empty prompt', { prompt: '' }, 'prompt'],
    ['too many characters', { prompt: 'x'.repeat(MAX_ROUTINE_PROMPT_CHARS + 1) }, 'prompt'],
    ['bad timezone', { timezone: 'Mars/Base' }, 'timezone'],
    ['bad cron', { cron: 'not a cron' }, 'cron'],
    ['blank cron', { cron: '   ' }, 'cron'],
    ['schedule without cron', { cron: null }, 'cron'],
  ] as const)('rejects %s', (_label, patch, field) => {
    expect(invalidField(() => validateFields({ ...fields, ...patch }))).toBe(field);
  });

  it('counts prompt bytes, not just characters', () => {
    const prompt = '€'.repeat(MAX_ROUTINE_PROMPT_BYTES / 2);
    expect(prompt.length).toBeLessThanOrEqual(MAX_ROUTINE_PROMPT_CHARS);
    expect(invalidField(() => validateFields({ ...fields, prompt }))).toBe('prompt');
  });

  it('requires an event filter for an event routine', () => {
    const f = { kind: 'event', cron: null, eventFilter: null } as const;
    expect(invalidField(() => validateShape(f))).toBe('event_filter');
  });

  it('keeps the platform-api error texts', () => {
    expect(() => validateSchedule('0 9 * * *', 'Mars/Base')).toThrow('invalid timezone');
    expect(() => validateSchedule('nope', 'UTC')).toThrow('invalid cron expression');
  });
});

describe('toJson', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('maps the row and computes next_fire_at after now', () => {
    const json = toJson(row, new Date('2026-03-01T10:00:00Z'));
    expect(json).toMatchObject({
      id: row.id,
      agent_id: row.agent_id,
      created_at: '2026-01-01T00:00:00.000Z',
      updated_at: '2026-01-02T00:00:00.000Z',
      version: 1767312000000000,
      next_fire_at: '2026-03-02T09:00:00.000Z',
    });
  });

  it('honours the routine timezone', () => {
    const json = toJson({ ...row, timezone: 'Asia/Tokyo' }, new Date('2026-03-01T10:00:00Z'));
    expect(json.next_fire_at).toBe('2026-03-02T00:00:00.000Z');
  });

  it.each([
    ['disabled', { enabled: false }],
    ['event', { kind: 'event', cron: null }],
    ['unparseable', { cron: 'garbage' }],
  ] as const)('has no next_fire_at when %s', (_label, patch) => {
    expect(toJson({ ...row, ...patch }, new Date()).next_fire_at).toBeNull();
  });
});
