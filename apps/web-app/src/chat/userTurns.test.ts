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

describe('applyUserMessage attachments', () => {
  const REF = {
    path: 'uploads/T1/01JAAAAAAAAAAAAAAAAAAAAAAA-a.png',
    version: 1,
    sha256: 'a'.repeat(64),
    name: 'a.png',
    mediaType: 'image/png',
    size: 5,
  };
  const OTHER = { ...REF, path: 'uploads/T1/01JBBBBBBBBBBBBBBBBBBBBBBB-a.png' };
  const event = (id: string, attachments: unknown, text = ''): ApiEvent => ({
    id,
    type: TYPE_MESSAGE_RECEIVED,
    occurred_at: SERVER_TIME,
    payload: { threadId: THREAD, text, attachments },
  });

  it('keeps an attachment-only message loaded from history', () => {
    const next = applyUserMessage(initialChatState, event('E1', [REF]), THREAD);
    expect(next.turns).toEqual([
      {
        id: 'user-event-E1',
        role: 'user',
        text: '',
        attachments: [REF],
        confirmed: true,
        at: SERVER_TIME,
      },
    ]);
  });

  it('still drops a message with neither text nor valid attachments', () => {
    expect(applyUserMessage(initialChatState, event('E1', []), THREAD).turns).toEqual([]);
    const junk = [{ path: 'uploads/T1/x' }, 'nope', null];
    expect(applyUserMessage(initialChatState, event('E2', junk), THREAD).turns).toEqual([]);
  });

  it('confirms two identical attachment-only messages one by one', () => {
    const optimistic = (id: string) => ({
      id,
      role: 'user' as const,
      text: '',
      attachments: [REF],
    });
    const start = { ...initialChatState, turns: [optimistic('u1'), optimistic('u2')] };
    const once = applyUserMessage(start, event('E1', [REF]), THREAD);
    const twice = applyUserMessage(once, event('E2', [REF]), THREAD);
    expect(once.turns.map((turn) => turn.confirmed)).toEqual([true, undefined]);
    expect(twice.turns.map((turn) => [turn.id, turn.confirmed])).toEqual([
      ['u1', true],
      ['u2', true],
    ]);
  });

  it('confirms the optimistic turn holding the same files, not just the same text', () => {
    const turns = [
      { id: 'u1', role: 'user' as const, text: '', attachments: [REF] },
      { id: 'u2', role: 'user' as const, text: '', attachments: [OTHER] },
    ];
    const next = applyUserMessage({ ...initialChatState, turns }, event('E1', [OTHER]), THREAD);
    expect(next.turns.map((turn) => turn.confirmed)).toEqual([undefined, true]);
  });

  it('does not confirm a text-only optimistic turn with a message that carries files', () => {
    const turns = [{ id: 'u1', role: 'user' as const, text: 'see', at: SENT_TIME }];
    const next = applyUserMessage(
      { ...initialChatState, turns },
      event('E1', [REF], 'see'),
      THREAD,
    );
    expect(next.turns).toHaveLength(2);
    expect(next.turns[1]).toMatchObject({ attachments: [REF], text: 'see' });
  });

  it('keeps two identical attachment-only messages from history as two turns', () => {
    const once = applyUserMessage(initialChatState, event('E1', [REF]), THREAD);
    expect(applyUserMessage(once, event('E2', [REF]), THREAD).turns).toHaveLength(2);
  });
});
