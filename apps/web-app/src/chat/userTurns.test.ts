import type { ApiEvent } from '../api';
import { dayBreaks } from './dayDivider';
import { initialChatState, type ChatState } from './chatState';
import { applyUserMessage, TYPE_MESSAGE_RECEIVED } from './userTurns';

const THREAD = 'T1';
const SERVER_TIME = '2026-11-01T09:30:00.000Z';
const SENT_TIME = '2026-11-01T09:29:58.000Z';

function message(occurred_at: string | undefined, text = 'hello'): ApiEvent {
  return {
    id: 'E1',
    type: TYPE_MESSAGE_RECEIVED,
    occurred_at,
    payload: { threadId: THREAD, text },
  };
}

describe('applyUserMessage timestamps', () => {
  it('stamps a history or echo turn with the event time', () => {
    const next = applyUserMessage(initialChatState, message(SERVER_TIME), THREAD);
    expect(next.turns[0]).toMatchObject({ role: 'user', confirmed: true, at: SERVER_TIME });
  });

  it('gives a confirmed optimistic turn the server time', () => {
    const optimistic: ChatState = {
      ...initialChatState,
      turns: [{ id: 'user-NEW', role: 'user', text: 'hello', at: SENT_TIME }],
    };
    const next = applyUserMessage(optimistic, message(SERVER_TIME), THREAD);
    expect(next.turns).toHaveLength(1);
    expect(next.turns[0]).toMatchObject({ confirmed: true, at: SERVER_TIME });
  });

  it('keeps the optimistic time when the event carries none', () => {
    const optimistic: ChatState = {
      ...initialChatState,
      turns: [{ id: 'user-NEW', role: 'user', text: 'hello', at: SENT_TIME }],
    };
    const next = applyUserMessage(optimistic, message(undefined), THREAD);
    expect(next.turns[0]?.at).toBe(SENT_TIME);
  });

  it('puts the day divider before the user turn', () => {
    const next = applyUserMessage(initialChatState, message(SERVER_TIME), THREAD);
    const stamps = [next.turns[0]?.at, SERVER_TIME];
    const breaks = dayBreaks(stamps, new Date(SERVER_TIME), 'en-US');
    expect(breaks[0]?.label).toBe('Today');
    expect(breaks[1]).toBeUndefined();
  });
});
