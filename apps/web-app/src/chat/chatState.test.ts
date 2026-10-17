import type { ThreadItem } from '../api';
import {
  DROP_NOTE_FALLBACK,
  DROP_NOTE_TEXT,
  chatReducer,
  initialChatState,
  type DropReason,
} from './chatState';
import { DROPPED_FIXTURES, DROPPED_SENDER_TASK, droppedEvent } from './droppedFixtures';

const THREAD = 'th';

function apply(event: ThreadItem, state = initialChatState) {
  return chatReducer(state, { type: 'event', event, threadId: THREAD });
}

describe('chatReducer', () => {
  it('carries the event time on an agent turn as at', () => {
    const payload = { threadId: THREAD, agentId: 'A1', text: 'hi' };
    const at = '2026-01-02T03:04:05.000Z';
    const timed = apply({ id: 'R1', type: 'agent.reply', payload, occurred_at: at });
    expect(timed.turns).toEqual([{ id: 'R1', role: 'agent', text: 'hi', agentId: 'A1', at }]);
    const untimed = apply({ id: 'R2', type: 'agent.reply', payload });
    expect(untimed.turns[0]).not.toHaveProperty('at');
  });

  it('ignores an event id it has already applied', () => {
    const created: ThreadItem = {
      id: 'C1',
      type: 'task.created',
      payload: { taskId: 'T1', threadId: THREAD },
    };
    const once = apply(created);
    expect(once.pending).toEqual(['T1']);
    expect(apply(created, once)).toBe(once);
  });

  it('ignores approval events entirely', () => {
    for (const type of ['approval.requested', 'approval.decided']) {
      const event = { id: type, type, payload: { threadId: THREAD, taskId: 'T1' } };
      expect(apply(event)).toBe(initialChatState);
    }
  });

  it('counts sends awaiting their task.created', () => {
    const turn = { id: 'u', role: 'user' as const, text: 'x' };
    const twice = [1, 2].reduce((s) => chatReducer(s, { type: 'sent', turn }), initialChatState);
    expect(twice.awaiting).toBe(2);
    const created = { id: 'C1', type: 'task.created', payload: { taskId: 'T1', threadId: THREAD } };
    const one = apply(created, twice);
    expect(one.awaiting).toBe(1);
    expect(one.working).toBe(true);
    const foreign = { id: 'C0', type: 'task.created', payload: { taskId: 'T0' } };
    expect(apply(foreign).awaiting).toBe(0);
  });

  it('attaches a failure to its task as an error turn', () => {
    const created = { id: 'C1', type: 'task.created', payload: { taskId: 'T1', threadId: THREAD } };
    const failed = { id: 'F1', type: 'task.failed', payload: { taskId: 'T1', error: 'bad' } };
    const next = apply(failed, apply(created));
    expect(next.turns).toEqual([{ id: 'task-error-T1', role: 'error', text: 'Error: bad' }]);
  });

  it('ignores a task.failed of another thread', () => {
    const payload = { taskId: 'T1', threadId: 'other', error: 'bad' };
    expect(apply({ id: 'F1', type: 'task.failed', payload }).closed).toEqual({});
  });

  describe('agent messages', () => {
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

    it('turns a valid item into one agent-message turn', () => {
      expect(apply(item('M1')).turns).toEqual([
        {
          id: 'M1',
          role: 'agent-message',
          text: 'please review',
          senderAgentId: 'A1',
          recipientAgentId: 'A2',
          hop: 1,
          correlationId: 'C1',
          threadId: THREAD,
          kind: 'handoff',
          at: '2026-01-02T03:04:05.000Z',
        },
      ]);
    });

    it('marks a hop 0 message as a delegation', () => {
      expect(apply(item('M1', { hop: 0 })).turns[0].kind).toBe('delegation');
    });

    it('renders an item once when applied from history and from the stream', () => {
      const once = apply(item('M1'));
      expect(apply(item('M1'), once)).toBe(once);
      expect(apply(item('M1'), once).turns).toHaveLength(1);
    });

    it('keeps order relative to agent replies and does not touch task state', () => {
      const reply = { id: 'R1', type: 'agent.reply', payload: { threadId: THREAD, text: 'hi' } };
      const next = apply(item('M2'), apply(item('M1'), apply(reply)));
      expect(next.turns.map((t) => t.id)).toEqual(['R1', 'M1', 'M2']);
      expect(next.pending).toEqual([]);
      expect(next.working).toBe(false);
    });

    it('orders agent messages by id whatever order they arrive in', () => {
      const reply = { id: 'R1', type: 'agent.reply', payload: { threadId: THREAD, text: 'hi' } };
      const arrived = [item('M3'), item('M1'), item('M2')].reduce(
        (state, next) => apply(next, state),
        apply(reply),
      );
      expect(arrived.turns.map((t) => t.id)).toEqual(['R1', 'M1', 'M2', 'M3']);
    });

    it('ignores items of another thread and malformed items', () => {
      expect(apply(item('M1', { thread_id: 'other' }))).toBe(initialChatState);
      const bad = [item('M1', { hop: -1 }), item('M1', { text: 7 }), item('M1', { id: '' })];
      for (const malformed of bad) {
        expect(apply(malformed as never)).toBe(initialChatState);
      }
    });
  });

  describe('dropped-message notes', () => {
    const created = {
      id: 'C1',
      type: 'task.created',
      payload: { taskId: DROPPED_SENDER_TASK, threadId: THREAD },
    };
    const inThread = apply(created);

    it.each(Object.entries(DROP_NOTE_TEXT))('shows a note for %s', (reason, text) => {
      const next = apply(DROPPED_FIXTURES[reason as DropReason], inThread);
      expect(next.turns).toEqual([
        {
          id: `dropped-note-dropped-${reason}`,
          role: 'note',
          text,
          reason,
          at: '2026-01-02T03:04:05.000Z',
        },
      ]);
    });

    it('words hop_limit as too many hand-offs in a row', () => {
      expect(DROP_NOTE_TEXT.hop_limit).toBe('Stopped: too many hand-offs in a row');
    });

    it('falls back to generic copy for an unknown reason', () => {
      expect(apply(droppedEvent('mystery'), inThread).turns[0].text).toBe(DROP_NOTE_FALLBACK);
    });

    it('places the note after the turns that came before it', () => {
      const reply = { id: 'R1', type: 'agent.reply', payload: { threadId: THREAD, text: 'hi' } };
      const next = apply(DROPPED_FIXTURES.rate_limit, apply(reply, inThread));
      expect(next.turns.map((t) => t.role)).toEqual(['agent', 'note']);
    });

    it('ignores a drop of a task this thread did not create', () => {
      expect(apply(DROPPED_FIXTURES.hop_limit).turns).toEqual([]);
    });

    it('shows a note once and keeps a note whose payload names the thread', () => {
      const once = apply(DROPPED_FIXTURES.hop_limit, inThread);
      expect(apply(DROPPED_FIXTURES.hop_limit, once)).toBe(once);
      const named = droppedEvent('hop_limit', 'N1');
      named.payload = { ...named.payload, threadId: THREAD };
      expect(apply(named).turns).toHaveLength(1);
    });
  });

  it('applies a task.completed that arrived before task.created', () => {
    const done = apply({ id: 'D1', type: 'task.completed', payload: { taskId: 'T1' } });
    const created = { id: 'C1', type: 'task.created', payload: { taskId: 'T1', threadId: THREAD } };
    expect(apply(created, done).working).toBe(false);
  });
});
