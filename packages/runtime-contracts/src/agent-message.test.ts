import { describe, expect, it } from 'vitest';
import {
  agentMessageToolInputSchema,
  effectiveRoomHops,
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
