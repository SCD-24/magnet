import type { ThreadItem } from '../api';
import { DROP_NOTE_TEXT, chatReducer, initialChatState } from './chatState';
import { droppedEvent } from './droppedFixtures';

const THREAD = 'th';

function apply(event: ThreadItem) {
  return chatReducer(initialChatState, { type: 'event', event, threadId: THREAD });
}

/** The pause note a dropped event of `reason` carrying `limit` shows in the room. */
function noteWith(reason: string, limit: unknown): string | undefined {
  const event = droppedEvent(reason, `N-${reason}-${String(limit)}`);
  event.payload = { ...event.payload, limit, threadId: THREAD };
  return apply(event).turns[0]?.text;
}

describe('pause notes for the loop guards', () => {
  const hops = (n: number) => `Agents paused after ${String(n)} handoffs. Reply to continue.`;
  const turns = (n: number) => `Agents paused after ${String(n)} agent turns. Reply to continue.`;

  it('words the defaults with the limit and what to do next', () => {
    expect(DROP_NOTE_TEXT.hop_limit).toBe(hops(3));
    expect(DROP_NOTE_TEXT.wake_limit).toBe(turns(10));
  });

  it('names the limit the event carries', () => {
    expect(noteWith('hop_limit', 5)).toBe(hops(5));
    expect(noteWith('wake_limit', 4)).toBe(turns(4));
  });

  it('falls back to the default when the limit is missing or not a positive number', () => {
    expect(noteWith('hop_limit', undefined)).toBe(DROP_NOTE_TEXT.hop_limit);
    expect(noteWith('wake_limit', 'x')).toBe(DROP_NOTE_TEXT.wake_limit);
    expect(noteWith('hop_limit', 0)).toBe(DROP_NOTE_TEXT.hop_limit);
  });
});
