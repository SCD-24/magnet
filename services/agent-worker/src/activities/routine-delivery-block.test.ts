import type { RunContext } from '@magnet/runtime-contracts';
import { describe, expect, it } from 'vitest';
import { stableContext, volatileContext } from './prompt-context.js';
import { NO_UPDATE_MARKER, routineDeliveryBlock } from './routine-delivery-block.js';

const base: RunContext = { turns: [], memoryItems: [] };
const ids = { threadId: 'th1', routineId: 'r1', routineName: 'Digest' };

describe('routineDeliveryBlock', () => {
  it('names the chat and the NO_UPDATE marker for chat delivery', () => {
    const text = routineDeliveryBlock({ ...base, routineDelivery: { kind: 'chat', ...ids } });
    expect(text).toContain('your chat with the user');
    expect(text).toContain(`exactly ${NO_UPDATE_MARKER}`);
    expect(text).toContain('always report');
  });

  it('names the room by title when the context lists it, else just "the room"', () => {
    const routineDelivery = { kind: 'room', roomId: 'room1', ...ids } as const;
    const named = routineDeliveryBlock({
      ...base,
      routineDelivery,
      rooms: [{ id: 'room1', title: 'Ops' }],
    });
    expect(named).toContain('the room "Ops"');
    const plain = routineDeliveryBlock({ ...base, routineDelivery });
    expect(plain).toContain('the room.');
    expect(plain).toContain(NO_UPDATE_MARKER);
  });

  it('is empty for runs-only and non-routine turns', () => {
    expect(routineDeliveryBlock(base)).toBe('');
  });

  it('is wired into the volatile context only, absent without routine delivery', () => {
    const routineDelivery = { kind: 'chat', ...ids } as const;
    expect(volatileContext({ ...base, routineDelivery })).toContain(NO_UPDATE_MARKER);
    expect(stableContext({ ...base, routineDelivery })).not.toContain(NO_UPDATE_MARKER);
    expect(volatileContext(base)).not.toContain(NO_UPDATE_MARKER);
  });
});
