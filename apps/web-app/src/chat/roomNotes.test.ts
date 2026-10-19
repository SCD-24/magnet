import type { ThreadItem } from '../api';
import { chatReducer, initialChatState } from './chatState';

const ROOM = 'room-1';

function apply(event: ThreadItem, threadId = ROOM) {
  return chatReducer(initialChatState, { type: 'event', event, threadId });
}

describe('room notes', () => {
  it('turns room.no_target into a note for this room', () => {
    const event = { id: 'E1', type: 'room.no_target', payload: { roomId: ROOM, eventId: 'M1' } };
    const [turn] = apply(event).turns;
    expect(turn).toMatchObject({ role: 'note', roomEvent: 'room.no_target' });
    expect(turn.text).toBe('No one was woken');
  });

  it('ignores room.no_target of another room', () => {
    const event = { id: 'E1', type: 'room.no_target', payload: { roomId: 'other', eventId: 'M1' } };
    expect(apply(event).turns).toEqual([]);
  });

  it('keeps the wake_capped fields', () => {
    const payload = { roomId: ROOM, eventId: 'M1', limit: 5, droppedAgentIds: ['A9'] };
    const [turn] = apply({ id: 'E2', type: 'room.wake_capped', payload }).turns;
    expect(turn).toMatchObject({
      roomEvent: 'room.wake_capped',
      limit: 5,
      droppedAgentIds: ['A9'],
    });
  });
});
