import { describe, expect, it } from 'vitest';
import { CreateRoutine, Routine, RoutineRun, UpdateRoutine } from './index.js';

const NAME_MAX = 120;
const schedule = {
  agent_id: 'A1',
  name: 'Morning digest',
  kind: 'schedule',
  cron: '0 9 * * *',
  timezone: 'Europe/Paris',
  prompt: 'Summarise my inbox',
};
const event = {
  agent_id: 'A1',
  name: 'On mail',
  kind: 'event',
  event_filter: { type: 'mail.received' },
  prompt: 'Triage',
};
const creates = (body: unknown): boolean => CreateRoutine.safeParse(body).success;

describe('CreateRoutine', () => {
  it('accepts a schedule and an event routine, applying defaults', () => {
    expect(creates(schedule)).toBe(true);
    const parsed = CreateRoutine.parse(event);
    expect(parsed.timezone).toBe('UTC');
    expect(parsed.enabled).toBe(true);
  });

  it('rejects a bad cron expression', () => {
    expect(creates({ ...schedule, cron: 'not a cron' })).toBe(false);
    expect(creates({ ...schedule, cron: '99 * * * *' })).toBe(false);
    expect(creates({ ...schedule, cron: '   ' })).toBe(false);
  });

  it('rejects a bad timezone', () => {
    expect(creates({ ...schedule, timezone: 'Mars/Base' })).toBe(false);
    expect(creates({ ...schedule, timezone: '' })).toBe(false);
  });

  it('rejects an empty prompt and an over-long name', () => {
    expect(creates({ ...schedule, prompt: '' })).toBe(false);
    expect(creates({ ...schedule, name: '' })).toBe(false);
    expect(creates({ ...schedule, name: 'x'.repeat(NAME_MAX + 1) })).toBe(false);
    expect(creates({ ...schedule, name: 'x'.repeat(NAME_MAX) })).toBe(true);
  });

  it('requires cron for schedule and event_filter for event routines', () => {
    expect(creates({ ...schedule, cron: undefined })).toBe(false);
    expect(creates({ ...schedule, cron: null })).toBe(false);
    expect(creates({ ...event, event_filter: undefined })).toBe(false);
    expect(creates({ ...event, event_filter: null })).toBe(false);
  });

  it('rejects unknown keys', () => {
    expect(creates({ ...schedule, extra: 1 })).toBe(false);
  });

  it('defaults delivery to chat and requires a room id for room delivery', () => {
    expect(CreateRoutine.parse(schedule).delivery).toBe('chat');
    expect(creates({ ...schedule, delivery: 'runs' })).toBe(true);
    expect(creates({ ...schedule, delivery: 'room', delivery_room_id: 'RM1' })).toBe(true);
    expect(creates({ ...schedule, delivery: 'room' })).toBe(false);
    expect(creates({ ...schedule, delivery: 'room', delivery_room_id: null })).toBe(false);
    expect(creates({ ...schedule, delivery: 'email' })).toBe(false);
  });
});

describe('UpdateRoutine', () => {
  it('accepts a partial update and validates changed fields', () => {
    expect(UpdateRoutine.safeParse({ enabled: false }).success).toBe(true);
    expect(UpdateRoutine.safeParse({ cron: 'bogus' }).success).toBe(false);
    expect(UpdateRoutine.safeParse({ timezone: 'Mars/Base' }).success).toBe(false);
    expect(UpdateRoutine.safeParse({ prompt: '' }).success).toBe(false);
    expect(UpdateRoutine.safeParse({ name: 'x'.repeat(NAME_MAX + 1) }).success).toBe(false);
    expect(UpdateRoutine.safeParse({ agent_id: 'A2' }).success).toBe(false);
  });

  it('accepts a delivery change and requires a room id when switching to room', () => {
    expect(UpdateRoutine.safeParse({ delivery: 'runs' }).success).toBe(true);
    expect(UpdateRoutine.safeParse({ delivery: 'room', delivery_room_id: 'RM1' }).success).toBe(
      true,
    );
    expect(UpdateRoutine.safeParse({ delivery: 'room' }).success).toBe(false);
    expect(UpdateRoutine.safeParse({ delivery: 'room', delivery_room_id: null }).success).toBe(
      false,
    );
  });
});

describe('response schemas', () => {
  it('Routine parses a stored routine', () => {
    const stored = {
      id: 'R1',
      agent_id: 'A1',
      name: 'Morning digest',
      kind: 'schedule',
      cron: '0 9 * * *',
      timezone: 'UTC',
      event_filter: null,
      prompt: 'p',
      enabled: true,
      delivery: 'chat',
      delivery_room_id: null,
      created_at: '2025-01-01T00:00:00Z',
      updated_at: '2025-01-01T00:00:00Z',
    };
    expect(Routine.safeParse(stored).success).toBe(true);
    expect(Routine.safeParse({ ...stored, kind: 'other' }).success).toBe(false);
    expect(
      Routine.safeParse({ ...stored, delivery: 'room', delivery_room_id: 'RM1' }).success,
    ).toBe(true);
    expect(Routine.safeParse({ ...stored, delivery: 'email' }).success).toBe(false);
  });

  it('RoutineRun parses a run', () => {
    const run = {
      routine_id: 'R1',
      task_id: 'T1',
      status: null,
      started_at: '2025-01-01T00:00:00Z',
    };
    expect(RoutineRun.safeParse(run).success).toBe(true);
    expect(RoutineRun.safeParse({ ...run, task_id: '' }).success).toBe(false);
  });
});
