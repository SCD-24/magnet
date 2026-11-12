import type { Agent, ThreadItem } from '../api';
import { chatReducer, initialChatState } from './chatState';
import type { Turn } from './chatTypes';
import { NO_TARGET_TEXT, noteBody } from './noteBody';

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

  it('notes a mention of a real agent that is not in the room', () => {
    const payload = { roomId: ROOM, eventId: 'M1', handle: 'ghost', agentId: 'A7' };
    const [turn] = apply({ id: 'E3', type: 'room.mention_ignored', payload }).turns;
    expect(turn).toMatchObject({ roomEvent: 'room.mention_ignored', handle: 'ghost' });
    expect(noteBody(turn as Turn, [])).toBe('@ghost is not in this room, so it was not woken.');
  });

  it('shows no note for a handle that names no agent', () => {
    const payload = { roomId: ROOM, eventId: 'M1', handle: 'mention' };
    expect(apply({ id: 'E4', type: 'room.mention_ignored', payload }).turns).toEqual([]);
  });

  it('never puts a literal @mention token in the no-target copy', () => {
    expect(NO_TARGET_TEXT).not.toContain('@mention');
  });

  it('notes the promoted lead of this room by handle', () => {
    const payload = { roomId: ROOM, leadAgentId: 'A2', previousLeadAgentId: 'A1' };
    const [turn] = apply({ id: 'E5', type: 'room.lead_changed', payload }).turns;
    expect(turn).toMatchObject({ role: 'note', roomEvent: 'room.lead_changed', leadAgentId: 'A2' });
    const agents = [{ id: 'A2', handle: 'qa-bot' } as Agent];
    expect(noteBody(turn as Turn, agents)).toBe('@qa-bot is now the lead');
  });

  it('notes a room left without a lead, and ignores another room', () => {
    const payload = { roomId: ROOM, leadAgentId: null, previousLeadAgentId: 'A1' };
    const [turn] = apply({ id: 'E6', type: 'room.lead_changed', payload }).turns;
    expect(noteBody(turn as Turn, [])).toBe('The room has no lead');
    const other = { id: 'E7', type: 'room.lead_changed', payload: { ...payload, roomId: 'x' } };
    expect(apply(other).turns).toEqual([]);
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
