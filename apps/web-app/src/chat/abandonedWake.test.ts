import type { ThreadItem } from '../api';
import { STALLED_ID, chatReducer, initialChatState, retryTurn, type ChatState } from './chatState';
import { applyThreadItem } from './sideTurns';
import { failureAnnouncement, failureCopy } from './failureCopy';
import { roomAnnouncement } from './roomAnnouncement';

const THREAD = 'th';
const AT = '2026-01-02T03:04:05.000Z';

function apply(event: ThreadItem, state: ChatState = initialChatState): ChatState {
  return chatReducer(state, { type: 'event', event, threadId: THREAD });
}

function abandoned(over: Record<string, unknown> = {}, id = 'AB1', agentId = 'a1'): ThreadItem {
  const payload = {
    subscriber: 'message-received',
    code: 'missing_active_version',
    eventId: 'M1',
    attempts: 20,
    ageMs: 900000,
    threadId: THREAD,
    agentId,
    ...over,
  };
  return { id, agent_id: agentId, type: 'agent_wake.event_abandoned', payload, occurred_at: AT };
}

const message: ThreadItem = {
  id: 'M1',
  type: 'message.received',
  payload: { threadId: THREAD, text: 'hello' },
};

describe('agent_wake.event_abandoned reducer', () => {
  it('adds one no_active_version failure card after the user message', () => {
    const state = apply(abandoned(), apply(message));
    expect(state.turns.map((turn) => turn.role)).toEqual(['user', 'failure']);
    expect(state.turns[1]).toEqual({
      id: 'abandoned-M1-a1',
      role: 'failure',
      text: '',
      code: 'no_active_version',
      eventId: 'AB1',
      agentId: 'a1',
      userTurnId: 'user-event-M1',
      retryCount: 0,
      at: AT,
    });
  });

  it('shows the card once however often the event is delivered or replayed', () => {
    const once = apply(abandoned(), apply(message));
    expect(apply(abandoned(), once)).toBe(once);
    const again = apply(abandoned({}, 'AB2'), once);
    expect(again.turns.filter((turn) => turn.role === 'failure')).toHaveLength(1);
  });

  it('settles the waiting send so no pending row or stalled card shows with it', () => {
    const sent = chatReducer(initialChatState, {
      type: 'sent',
      turn: { id: 'u1', role: 'user', text: 'hello' },
    });
    const stalled = chatReducer(sent, { type: 'phase', phase: 'stalled' });
    expect(stalled.working).toBe(true);
    const next = apply(abandoned(), stalled);
    expect(next.awaiting).toBe(0);
    expect(next.working).toBe(false);
    expect(next.turns.at(-1)).toMatchObject({ code: 'no_active_version', userTurnId: 'u1' });
  });

  describe('beside a side question (/btw)', () => {
    const sent = chatReducer(initialChatState, {
      type: 'sent',
      turn: { id: 'u1', role: 'user', text: 'main' },
    });
    const sideMessage = (id: string): ThreadItem => ({
      id,
      type: 'message.received',
      payload: { threadId: THREAD, text: 'why?', side: true },
    });
    const withSide = applyThreadItem(sent, sideMessage('M1'), THREAD);

    it("settles no send for the side question's card and retries it as a side one", () => {
      const next = apply(abandoned(), withSide);
      expect(next.awaiting).toBe(1);
      expect(next.turns.at(-1)).toMatchObject({ side: true, userTurnId: 'user-event-M1' });
      expect(retryTurn(next, 'abandoned-M1-a1')?.text).toBe('why?');
    });

    it('never takes the side question for the latest thread message', () => {
      const next = apply(abandoned({ eventId: 'GONE' }), withSide);
      expect(next.turns.at(-1)).toMatchObject({ userTurnId: 'u1' });
      expect(next.turns.at(-1)?.side).toBeUndefined();
      const stalled = chatReducer(withSide, { type: 'phase', phase: 'stalled' });
      expect(retryTurn(stalled, STALLED_ID)?.id).toBe('u1');
    });
  });

  it('gives one card per agent in a room', () => {
    const state = apply(abandoned({}, 'AB2', 'a2'), apply(abandoned(), apply(message)));
    const cards = state.turns.filter((turn) => turn.role === 'failure');
    expect(cards.map((turn) => turn.agentId)).toEqual(['a1', 'a2']);
  });

  it('keeps the card retryable: Retry resends the user message', () => {
    const state = apply(abandoned(), apply(message));
    expect(retryTurn(state, 'abandoned-M1-a1')?.text).toBe('hello');
    const retried = chatReducer(state, { type: 'retried', id: 'abandoned-M1-a1' });
    expect(retried.turns.some((turn) => turn.role === 'failure')).toBe(false);
    expect(retried.working).toBe(true);
  });

  it('ignores other abandon codes, other threads and events without a thread', () => {
    expect(apply(abandoned({ code: 'Unavailable' })).turns).toEqual([]);
    expect(apply(abandoned({ threadId: 'other' })).turns).toEqual([]);
    expect(apply(abandoned({ threadId: undefined })).turns).toEqual([]);
  });
});

describe('no_active_version copy', () => {
  it('names the agent and says nothing was sent', () => {
    const copy = failureCopy('no_active_version', '@atlas');
    expect(copy.message).toBe('@atlas has no active version, so it did not get your message.');
    expect(copy.hint).toBe('Nothing was sent to it. Fix the agent, then send your message again.');
    expect(copy.action).toBe('retry');
    expect(copy.message + (copy.hint ?? '')).not.toMatch(/publish/i);
  });

  it('falls back to "This agent" for an unknown handle', () => {
    expect(failureCopy('no_active_version', 'Agent').message).toBe(
      'This agent has no active version, so it did not get your message.',
    );
  });

  it('announces message and hint once', () => {
    const text = failureAnnouncement('no_active_version', '@atlas');
    expect(text.match(/has no active version/g)).toHaveLength(1);
    expect(text).toContain('Nothing was sent to it.');
    const turns = apply(abandoned(), apply(message)).turns;
    const agents = [{ id: 'a1', handle: 'atlas' }] as Parameters<typeof roomAnnouncement>[1];
    expect(roomAnnouncement(turns, agents, [])).toBe(text);
  });
});
