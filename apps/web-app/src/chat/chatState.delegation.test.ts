import type { ThreadItem } from '../api';
import { chatReducer, initialChatState } from './chatState';

const THREAD = 'th';
const CHILD = 'M1';

function apply(event: ThreadItem, state = initialChatState) {
  return chatReducer(state, { type: 'event', event, threadId: THREAD });
}

const item = (id: string, over: Record<string, unknown> = {}) => ({
  type: 'agent_message' as const,
  id,
  thread_id: THREAD,
  sender_agent_id: 'A1',
  recipient_agent_id: 'A2',
  correlation_id: 'C1',
  hop: 1,
  text: 'please review',
  created_at: '2026-01-02T03:04:05.000Z',
  ...over,
});

/** A delegation row as the system writes it: in the new child thread, sender thread recorded. */
const delegation = (over: Record<string, unknown> = {}) =>
  item(CHILD, { hop: 0, kind: 'delegation', thread_id: CHILD, sender_thread_id: THREAD, ...over });

describe('agent message kinds', () => {
  it('maps kind, in_reply_to and room_id onto the turn', () => {
    const turnOf = (over: Record<string, unknown>) => apply(item('M1', over)).turns[0];
    expect(turnOf({ hop: 0, kind: 'delegation' }).kind).toBe('delegation');
    const result = turnOf({ kind: 'delegation_result', in_reply_to: 'D1' });
    expect(result.kind).toBe('delegation_result');
    expect(result.inReplyTo).toBe('D1');
    const reply = turnOf({ in_reply_to: 'M0' });
    expect(reply.kind).toBe('reply');
    expect(reply.inReplyTo).toBe('M0');
    expect(turnOf({ in_reply_to: null })).not.toHaveProperty('inReplyTo');
    expect(turnOf({ room_id: THREAD, hop: 1 }).kind).toBe('handoff');
    expect(turnOf({ room_id: THREAD, hop: 0 }).kind).toBe('delegation');
  });
});

describe('delegation rows', () => {
  it('shows in the sender thread though written in the child thread', () => {
    const next = apply(delegation() as never);
    expect(next.turns.map((t) => t.id)).toEqual([CHILD]);
    expect(next.turns[0].kind).toBe('delegation');
  });

  it('shows once when it arrives from history and from the live stream', () => {
    const once = apply(delegation() as never);
    expect(apply(delegation() as never, once)).toBe(once);
  });

  it('shows in the child thread itself', () => {
    const child = chatReducer(initialChatState, {
      type: 'event',
      event: delegation({ sender_thread_id: 'other' }) as never,
      threadId: CHILD,
    });
    expect(child.turns).toHaveLength(1);
  });

  it('ignores a delegation of another sender thread and a non-delegation naming this one', () => {
    expect(apply(delegation({ sender_thread_id: 'other' }) as never)).toBe(initialChatState);
    const plain = item('M2', { thread_id: 'other', sender_thread_id: THREAD });
    expect(apply(plain as never)).toBe(initialChatState);
    const result = item('M3', {
      kind: 'delegation_result',
      thread_id: 'other',
      sender_thread_id: THREAD,
    });
    expect(apply(result as never)).toBe(initialChatState);
  });
});
