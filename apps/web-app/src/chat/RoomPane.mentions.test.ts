import type { Agent } from '../api';
import { mentionHandles } from './RoomPane';

const member = (handle: string) => ({ handle }) as Agent;

describe('mentionHandles', () => {
  it('offers @everyone once the room has two or more members', () => {
    expect(mentionHandles([member('@a'), member('@b')])).toEqual(['a', 'b', 'everyone']);
  });

  it('does not offer @everyone for a room of one or none', () => {
    expect(mentionHandles([member('@a')])).toEqual(['a']);
    expect(mentionHandles([])).toEqual([]);
  });
});
