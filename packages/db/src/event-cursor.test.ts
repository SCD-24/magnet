import { decodeTime, encodeTime } from 'ulid';
import { describe, expect, it } from 'vitest';
import { CURSOR_LOOKBACK_MS, lookbackFloor } from './event-cursor.js';

const ULID_TIME_LEN = 10;
const BASE_MS = 1_700_000_000_000;

describe('lookbackFloor', () => {
  it('returns null without a cursor', () => {
    expect(lookbackFloor(null)).toBeNull();
  });

  it('steps back by the lookback window with a zeroed random part', () => {
    const cursor = encodeTime(BASE_MS, ULID_TIME_LEN) + 'ZZZZZZZZZZZZZZZZ';
    const floor = lookbackFloor(cursor);
    expect(floor).not.toBeNull();
    expect(decodeTime(floor ?? '')).toBe(BASE_MS - CURSOR_LOOKBACK_MS);
    expect(floor?.endsWith('0000000000000000')).toBe(true);
  });

  it('clamps at zero for very early cursors', () => {
    const cursor = encodeTime(1, ULID_TIME_LEN) + '0000000000000000';
    expect(decodeTime(lookbackFloor(cursor) ?? '')).toBe(0);
  });
});
