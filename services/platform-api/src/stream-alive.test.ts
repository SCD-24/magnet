import { describe, expect, it, vi } from 'vitest';
import { ALIVE_CHANNEL, parseAfter, parseAlive, parseNotice, sendAlive } from './stream-alive.js';

const USER_ID = '01HZZZZZZZZZZZZZZZZZZZZZZZ';
const TASK_ID = '01HZX3Q8V0K6M2N4P5R7S9T1WC';

function payload(fields: Record<string, unknown>): string {
  return JSON.stringify(fields);
}

describe('parseAlive', () => {
  it('returns the user and task ids of a valid payload', () => {
    expect(parseAlive(payload({ user_id: USER_ID, task_id: TASK_ID }))).toEqual({
      userId: USER_ID,
      taskId: TASK_ID,
    });
  });

  it('uses the task_alive channel name', () => {
    expect(ALIVE_CHANNEL).toBe('task_alive');
  });

  it.each([
    ['undefined', undefined],
    ['not JSON', '{user_id:'],
    ['JSON null', 'null'],
    ['JSON array', JSON.stringify([USER_ID, TASK_ID])],
    ['JSON number', '42'],
    ['missing user_id', payload({ task_id: TASK_ID })],
    ['missing task_id', payload({ user_id: USER_ID })],
    ['numeric user_id', payload({ user_id: 1, task_id: TASK_ID })],
    ['null task_id', payload({ user_id: USER_ID, task_id: null })],
    ['lowercase user_id', payload({ user_id: USER_ID.toLowerCase(), task_id: TASK_ID })],
    ['lowercase task_id', payload({ user_id: USER_ID, task_id: TASK_ID.toLowerCase() })],
    ['25-char task_id', payload({ user_id: USER_ID, task_id: TASK_ID.slice(0, 25) })],
    ['27-char task_id', payload({ user_id: USER_ID, task_id: `${TASK_ID}0` })],
    ['first char 8', payload({ user_id: USER_ID, task_id: `8${TASK_ID.slice(1)}` })],
    [
      'illegal letter I',
      payload({ user_id: USER_ID, task_id: `${TASK_ID.slice(0, 5)}I${TASK_ID.slice(6)}` }),
    ],
    [
      'illegal letter L',
      payload({ user_id: USER_ID, task_id: `${TASK_ID.slice(0, 5)}L${TASK_ID.slice(6)}` }),
    ],
    [
      'illegal letter O',
      payload({ user_id: USER_ID, task_id: `${TASK_ID.slice(0, 5)}O${TASK_ID.slice(6)}` }),
    ],
    [
      'illegal letter U',
      payload({ user_id: USER_ID, task_id: `${TASK_ID.slice(0, 5)}U${TASK_ID.slice(6)}` }),
    ],
    ['oversized user_id', payload({ user_id: 'A'.repeat(100_000), task_id: TASK_ID })],
  ])('returns undefined for %s', (_label, raw) => {
    expect(() => parseAlive(raw)).not.toThrow();
    expect(parseAlive(raw)).toBeUndefined();
  });
});

describe('sendAlive', () => {
  it('sends one exact alive frame per socket through the given sender', () => {
    const send = vi.fn();
    const first = { id: 1 };
    const second = { id: 2 };
    sendAlive(new Set([first, second]), TASK_ID, send);
    const frame = { type: 'alive', taskId: TASK_ID };
    expect(send.mock.calls).toEqual([
      [first, frame],
      [second, frame],
    ]);
  });

  it('is a no-op for a user with no sockets', () => {
    const send = vi.fn();
    expect(() => sendAlive(undefined, TASK_ID, send)).not.toThrow();
    expect(() => sendAlive(new Set(), TASK_ID, send)).not.toThrow();
    expect(send).not.toHaveBeenCalled();
  });
});

describe('parseNotice', () => {
  it('returns id and user_id of a valid notice', () => {
    expect(parseNotice(payload({ id: 'e1', user_id: USER_ID, extra: true }))).toEqual({
      id: 'e1',
      user_id: USER_ID,
    });
  });

  it.each([
    ['undefined', undefined],
    ['not JSON', 'nope'],
    ['missing id', payload({ user_id: USER_ID })],
    ['numeric user_id', payload({ id: 'e1', user_id: 7 })],
  ])('returns undefined for %s', (_label, raw) => {
    expect(parseNotice(raw)).toBeUndefined();
  });
});

describe('parseAfter', () => {
  it('passes a string cursor through', () => {
    expect(parseAfter('01HZZZZZZZZZZZZZZZZZZZZZZZ')).toBe('01HZZZZZZZZZZZZZZZZZZZZZZZ');
  });

  it('maps undefined and null to undefined', () => {
    expect(parseAfter(undefined)).toBeUndefined();
    expect(parseAfter(null)).toBeUndefined();
  });

  it('maps any non-string to the never-replayable empty cursor', () => {
    expect(parseAfter(42)).toBe('');
    expect(parseAfter({})).toBe('');
  });
});

describe('queued alive notices', () => {
  it('parses queued: true and drops any other queued value', () => {
    const base = { user_id: USER_ID, task_id: TASK_ID };
    expect(parseAlive(payload({ ...base, queued: true }))).toEqual({
      userId: USER_ID,
      taskId: TASK_ID,
      queued: true,
    });
    expect(parseAlive(payload({ ...base, queued: 'yes' }))).toEqual({
      userId: USER_ID,
      taskId: TASK_ID,
    });
  });

  it('sends a queued frame only when asked', () => {
    const send = vi.fn();
    sendAlive(['ws'], TASK_ID, send, false, true);
    sendAlive(['ws'], TASK_ID, send);
    expect(send.mock.calls).toEqual([
      ['ws', { type: 'alive', taskId: TASK_ID, queued: true }],
      ['ws', { type: 'alive', taskId: TASK_ID }],
    ]);
  });
});

describe('alive status', () => {
  const base = { user_id: USER_ID, task_id: TASK_ID };
  const retrying = {
    kind: 'retrying',
    attempt: 2,
    maxAttempts: 6,
    delayMs: 4000,
    reason: 'rate_limited',
    upstreamStatus: 429,
  };

  it.each([
    ['retrying', retrying],
    ['slow', { kind: 'slow', waitingMs: 180_000 }],
  ])('parses a valid %s status', (_label, status) => {
    expect(parseAlive(payload({ ...base, status }))).toEqual({
      userId: USER_ID,
      taskId: TASK_ID,
      status,
    });
  });

  it.each([
    ['unknown kind', { kind: 'bogus' }],
    ['non-object', 'retrying'],
    ['null', null],
    ['zero attempt', { ...retrying, attempt: 0 }],
    ['unknown reason', { ...retrying, reason: 'nope' }],
    ['negative waitingMs', { kind: 'slow', waitingMs: -1 }],
  ])('drops an invalid status (%s) and keeps the notice', (_label, status) => {
    expect(parseAlive(payload({ ...base, queued: true, status }))).toEqual({
      userId: USER_ID,
      taskId: TASK_ID,
      queued: true,
    });
  });

  it('leaves a notice without status exactly as before', () => {
    expect(Object.keys(parseAlive(payload(base)) ?? {})).toEqual(['userId', 'taskId']);
  });

  it('sends the status on the frame only when given', () => {
    const send = vi.fn();
    const status = { kind: 'slow' as const, waitingMs: 1000 };
    sendAlive(['ws'], TASK_ID, send, false, false, status);
    sendAlive(['ws'], TASK_ID, send);
    expect(send.mock.calls).toEqual([
      ['ws', { type: 'alive', taskId: TASK_ID, status }],
      ['ws', { type: 'alive', taskId: TASK_ID }],
    ]);
  });
});
