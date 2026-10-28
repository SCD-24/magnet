import { describe, expect, it } from 'vitest';
import {
  agentMessageToolInputSchema,
  effectiveRoomHops,
  normalizeMentionHyphens,
  ROOM_MAX_AGENTS,
} from './agent-message.js';

describe('effectiveRoomHops', () => {
  it('gives a room at least one turn per agent, capped at ROOM_MAX_AGENTS', () => {
    expect(ROOM_MAX_AGENTS).toBe(8);
    expect(effectiveRoomHops(3, 3)).toBe(3);
    expect(effectiveRoomHops(3, 4)).toBe(4);
    expect(effectiveRoomHops(3, 5)).toBe(5);
    expect(effectiveRoomHops(3, 8)).toBe(8);
    expect(effectiveRoomHops(3, 9)).toBe(8);
    expect(effectiveRoomHops(10, 2)).toBe(8);
    expect(effectiveRoomHops(3, 1)).toBe(3);
  });
});

describe('normalizeMentionHyphens', () => {
  it.each([
    ['U+2010 HYPHEN', '\u2010'],
    ['U+2011 NON-BREAKING HYPHEN', '\u2011'],
    ['U+2012 FIGURE DASH', '\u2012'],
    ['U+2212 MINUS SIGN', '\u2212'],
    ['U+FE63 SMALL HYPHEN-MINUS', '\uFE63'],
    ['U+FF0D FULLWIDTH HYPHEN-MINUS', '\uFF0D'],
  ])('maps %s to ASCII hyphen', (_name, glyph) => {
    expect(normalizeMentionHyphens(`@a${glyph}2`)).toBe('@a-2');
  });

  it('leaves en dash and em dash untouched as prose punctuation', () => {
    expect(normalizeMentionHyphens('@a-1—thanks')).toBe('@a-1—thanks');
    expect(normalizeMentionHyphens('@a–2')).toBe('@a–2');
  });

  it('leaves plain ASCII text unchanged', () => {
    expect(normalizeMentionHyphens('ping @a-2 - ok?')).toBe('ping @a-2 - ok?');
  });

  it('preserves length, since each replaced character is one UTF-16 unit', () => {
    const text = '@a\u2011b \u2212 \uFF0D\uFE63 —';
    expect(normalizeMentionHyphens(text)).toHaveLength(text.length);
  });
});

describe('agentMessageToolInputSchema', () => {
  it('accepts a direct send and strips the removed room and to keys', () => {
    const parsed = agentMessageToolInputSchema.parse({
      recipient: '@peer',
      text: 'hi',
      room: true,
      to: ['@critic'],
    });
    expect(parsed).toEqual({ recipient: '@peer', text: 'hi' });
    expect(parsed).not.toHaveProperty('room');
    expect(parsed).not.toHaveProperty('to');
  });

  it('rejects a send without a recipient', () => {
    expect(agentMessageToolInputSchema.safeParse({ text: 'hi' }).success).toBe(false);
    expect(agentMessageToolInputSchema.safeParse({ text: 'hi', room: true }).success).toBe(false);
  });
});
