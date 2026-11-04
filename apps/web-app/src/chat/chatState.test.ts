import type { ThreadItem } from '../api';
import {
  DROP_NOTE_FALLBACK,
  DROP_NOTE_TEXT,
  chatReducer,
  initialChatState,
  retryTurn,
  showsWorking,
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

  describe('user messages', () => {
    const received = (id: string, text: string, threadId = THREAD): ThreadItem => ({
      id,
      type: 'message.received',
      payload: { threadId, text, targetAgentId: 'A1' },
    });

    it('shows a loaded message.received as a user turn, in event order', () => {
      const reply = { id: 'R1', type: 'agent.reply', payload: { threadId: THREAD, text: 'yo' } };
      const state = [received('M1', 'hi'), reply, received('M2', 'again')].reduce(
        (s, event) => apply(event, s),
        initialChatState,
      );
      expect(state.turns.map((t) => [t.role, t.text])).toEqual([
        ['user', 'hi'],
        ['agent', 'yo'],
        ['user', 'again'],
      ]);
      expect(state.awaiting).toBe(0);
      expect(state.working).toBe(false);
    });

    it('confirms the optimistic turn instead of adding a second bubble', () => {
      const turn = { id: 'u1', role: 'user' as const, text: 'hi' };
      const sent = chatReducer(initialChatState, { type: 'sent', turn });
      const echoed = apply(received('M1', 'hi'), sent);
      expect(echoed.turns).toEqual([{ ...turn, confirmed: true }]);
      expect(echoed.awaiting).toBe(1);
      expect(apply(received('M1', 'hi'), echoed)).toBe(echoed);
    });

    it('ignores other threads and empty text', () => {
      expect(apply(received('M1', 'hi', 'other')).turns).toEqual([]);
      expect(apply(received('M2', '')).turns).toEqual([]);
    });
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

  it('attaches a failure to its task as a structured failure turn without raw text', () => {
    const created = { id: 'C1', type: 'task.created', payload: { taskId: 'T1', threadId: THREAD } };
    const at = '2026-01-02T03:04:05.000Z';
    const payload = {
      taskId: 'T1',
      error: 'WorkflowExecutionAlreadyStarted: temporal',
      code: 'auth',
    };
    const next = apply({ id: 'F1', type: 'task.failed', payload, occurred_at: at }, apply(created));
    expect(next.turns).toEqual([
      { id: 'task-error-T1', role: 'failure', text: '', code: 'auth', taskId: 'T1', at },
    ]);
    expect(JSON.stringify(next.turns)).not.toContain('temporal');
    expect(next.working).toBe(false);
  });

  it('treats a missing or unrecognised failure code as unknown', () => {
    const created = { id: 'C1', type: 'task.created', payload: { taskId: 'T1', threadId: THREAD } };
    const missing = apply(
      { id: 'F1', type: 'task.failed', payload: { taskId: 'T1' } },
      apply(created),
    );
    expect(missing.turns[0]).toMatchObject({ role: 'failure', code: 'unknown' });
    const created2 = {
      id: 'C2',
      type: 'task.created',
      payload: { taskId: 'T2', threadId: THREAD },
    };
    const payload = { taskId: 'T2', code: 'nope' };
    const odd = apply({ id: 'F2', type: 'task.failed', payload }, apply(created2));
    expect(odd.turns[0]).toMatchObject({ role: 'failure', code: 'unknown' });
  });

  it('ignores a task.failed of another thread', () => {
    const payload = { taskId: 'T1', threadId: 'other', error: 'bad' };
    expect(apply({ id: 'F1', type: 'task.failed', payload }).closed).toEqual({});
  });

  describe('pending turn', () => {
    const user = { id: 'u1', role: 'user' as const, text: 'do it' };
    const created = { id: 'C1', type: 'task.created', payload: { taskId: 'T1', threadId: THREAD } };
    const sentState = () => chatReducer(initialChatState, { type: 'sent', turn: user });
    const running = () => apply(created, sentState());
    const failed = (code?: string, id = 'F1') => ({
      id,
      type: 'task.failed',
      payload: { taskId: 'T1', threadId: THREAD, code },
    });

    it('moves from thinking to still working to stalled as timers fire', () => {
      const state = running();
      expect(state.phase).toBe('thinking');
      const still = chatReducer(state, { type: 'phase', phase: 'still' });
      expect(still.phase).toBe('still');
      expect(chatReducer(still, { type: 'phase', phase: 'stalled' }).phase).toBe('stalled');
    });

    it('showsWorking clears when the turn stalls, fails or is cancelled', () => {
      expect(showsWorking(initialChatState)).toBe(false);
      const state = running();
      expect(showsWorking(state)).toBe(true);
      expect(showsWorking(chatReducer(state, { type: 'phase', phase: 'still' }))).toBe(true);
      const stalled = chatReducer(state, { type: 'phase', phase: 'stalled' });
      expect(stalled.working).toBe(true);
      expect(showsWorking(stalled)).toBe(false);
      expect(showsWorking(apply(failed('provider'), stalled))).toBe(false);
      expect(showsWorking(chatReducer(stalled, { type: 'cancel' }))).toBe(false);
      const progress = { id: 'P1', type: 'task.progress', payload: { taskId: 'T1' } };
      expect(showsWorking(apply(progress, stalled))).toBe(true);
    });

    it('ignores a phase change when nothing is pending', () => {
      expect(chatReducer(initialChatState, { type: 'phase', phase: 'stalled' })).toBe(
        initialChatState,
      );
    });

    it('resets the clock on any event of the thread, even a stalled one', () => {
      const stalled = chatReducer(running(), { type: 'phase', phase: 'stalled' });
      const progress = { id: 'P1', type: 'task.progress', payload: { taskId: 'T1' } };
      const next = apply(progress, stalled);
      expect(next.phase).toBe('thinking');
      expect(next.activity).toBe(stalled.activity + 1);
    });

    it('does not reset on events of another thread or ones already applied', () => {
      const state = chatReducer(running(), { type: 'phase', phase: 'still' });
      const foreign = { id: 'X1', type: 'agent.reply', payload: { threadId: 'other', text: 'x' } };
      expect(apply(foreign, state).phase).toBe('still');
      const approval = { id: 'A1', type: 'approval.requested', payload: { threadId: THREAD } };
      const again = apply(approval, state);
      expect(again.phase).toBe('thinking');
    });

    it('falls back to thinking once nothing is pending', () => {
      const still = chatReducer(running(), { type: 'phase', phase: 'still' });
      const done = apply({ id: 'D1', type: 'task.completed', payload: { taskId: 'T1' } }, still);
      expect(done.working).toBe(false);
      expect(done.phase).toBe('thinking');
    });

    it('cancel stops the pending turn, adds Stopped. and ignores its late events', () => {
      const stopped = chatReducer(running(), { type: 'cancel' });
      expect(stopped.working).toBe(false);
      expect(stopped.turns.at(-1)).toMatchObject({
        role: 'note',
        text: 'Stopped.',
        reason: 'cancelled',
      });
      const late = apply(failed('provider'), stopped);
      expect(late.turns).toHaveLength(stopped.turns.length);
      expect(chatReducer(stopped, { type: 'cancel' })).toBe(stopped);
    });

    it('cancel before task.created ignores that task when it arrives', () => {
      const stopped = chatReducer(sentState(), { type: 'cancel' });
      expect(stopped.working).toBe(false);
      expect(apply(created, stopped).working).toBe(false);
    });

    it('shows Stopped. for a task.cancelled event of a pending task', () => {
      const next = apply(
        { id: 'K1', type: 'task.cancelled', payload: { taskId: 'T1' } },
        running(),
      );
      expect(next.working).toBe(false);
      expect(next.turns.at(-1)).toMatchObject({ role: 'note', text: 'Stopped.' });
    });

    it('retry removes the card, keeps the user bubble and counts the attempt', () => {
      const failedState = apply(failed('provider'), running());
      const card = failedState.turns.find((turn) => turn.role === 'failure');
      expect(card).toMatchObject({ userTurnId: 'u1', retryCount: 0 });
      expect(retryTurn(failedState, 'task-error-T1')?.text).toBe('do it');
      const retried = chatReducer(failedState, { type: 'retried', id: 'task-error-T1' });
      expect(retried.turns.map((turn) => turn.role)).toEqual(['user']);
      expect(retried.working).toBe(true);
      expect(retried.retries).toEqual({ u1: 1 });
      expect(retryTurn(retried, 'task-error-T1')).toBeUndefined();
      expect(chatReducer(retried, { type: 'retried', id: 'task-error-T1' })).toBe(retried);
    });

    it('finds the attachments of the message to retry, also with no text', () => {
      const ref = { path: 'uploads/T/1-a', version: 1, sha256: 'a'.repeat(64), name: 'a' };
      const only = { ...user, text: '', attachments: [{ ...ref, mediaType: 'a/b', size: 1 }] };
      const failedState = apply(failed('provider'), { ...running(), turns: [only] });
      expect(retryTurn(failedState, 'task-error-T1')).toBe(only);
    });

    it('stamps the retry count of the message on its next failure', () => {
      const state = { ...running(), retries: { u1: 3 } };
      const next = apply(failed('provider'), state);
      expect(next.turns.find((turn) => turn.role === 'failure')?.retryCount).toBe(3);
    });

    it('retry on a stalled turn abandons it silently and sends again', () => {
      const stalled = chatReducer(running(), { type: 'phase', phase: 'stalled' });
      expect(retryTurn(stalled, 'stalled')?.text).toBe('do it');
      const retried = chatReducer(stalled, { type: 'retried', id: 'stalled' });
      expect(retried.turns).toEqual([user]);
      expect(retried.pending).toEqual([]);
      expect(retried.awaiting).toBe(1);
      expect(retried.phase).toBe('thinking');
    });

    it('puts the card back when the retry could not be sent', () => {
      const failedState = apply(failed('no_worker'), running());
      const card = failedState.turns[1];
      const retried = chatReducer(failedState, { type: 'retried', id: card.id });
      const back = chatReducer(retried, { type: 'retryFailed', turn: card, message: 'x' });
      expect(back.turns).toEqual(failedState.turns);
      expect(back.retries).toEqual({ u1: 0 });
      expect(back.working).toBe(false);
    });

    it('does not count a room send as awaiting a task on retry', () => {
      const failedState = apply(failed(), running());
      const retried = chatReducer(failedState, {
        type: 'retried',
        id: 'task-error-T1',
        quiet: true,
      });
      expect(retried.working).toBe(false);
    });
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
          kind: 'message',
          at: '2026-01-02T03:04:05.000Z',
        },
      ]);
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
          ...(reason === 'taint_held' || reason === 'guard_denied' || reason === 'guard_unavailable'
            ? { senderAgentId: 'agent-sender', recipientAgentId: 'agent-recipient' }
            : {}),
          ...(reason === 'hop_limit' || reason === 'wake_limit'
            ? { droppedAgentIds: ['agent-recipient'], limit: reason === 'hop_limit' ? 3 : 10 }
            : {}),
          at: '2026-01-02T03:04:05.000Z',
        },
      ]);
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
